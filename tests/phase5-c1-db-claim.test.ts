/**
 * Phase 5.5, Task D (C1) — atomic database-backed token consumption.
 *
 * Proves the wiring from ~/workspace/SMARTBUY_AI_PHASE5_4_C1_IMAGE_DESIGN_2026-11-23.md
 * §1.6 (the 11 planned tests), plus the two behaviours the task
 * brief names on top of them: the audit trail never exposes the
 * token value, and the preview route records a binding row at
 * issue time (so a token is only ever issued with a durable
 * single-use record behind it).
 *
 * Test map (design §1.6 → test here):
 *   1 replay from a second instance → 'replayed token: a second
 *      application instance is blocked by the DB claim, not memory'
 *   2 concurrent double-claim → 'two approves racing the same token'
 *   3 expired token → 'expired token'
 *   4 fabricated rows → 'fabricated price'
 *   5 no-secret fail-closed → 'no signing secret'
 *   6 table missing (42P01) → 'bindings table missing'
 *   7 row missing → 'valid token, no binding row'
 *   8 claim error → 'database error during the claim'
 *   9 preview record failure → 'preview binding insert fails'
 *  10 happy path end-to-end → 'valid token: claim → verified stamps'
 *  11 045 unapplied (legacy mode) → 'migration 045 unapplied'
 *  + 'audit log and responses never contain the token value'
 *  + 'preview records the binding row at issue time'
 * "Existing behaviour remains compatible" is proven by the
 * untouched pre-existing C1 suites (16/16 binding + 9/9 review +
 * 4/4 gate-failure + 7/7 approve-route) passing in the full run.
 *
 * No DB, no network: the Supabase service client is faked with an
 * in-memory store (same chainable-builder shape the services use),
 * extended with a fake `intake_preview_bindings` table whose
 * UPDATE applies atomically (synchronous, like Postgres taking
 * the row lock for the statement) and whose failure modes are
 * switchable per test. The eBay search + budget are mocked; the
 * signing secret is a test-only value.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  canonicalPreviewRowsHash,
  claimPreviewBindingConsumed,
  createMemoryPreviewConsumptionStore,
  issuePreviewToken,
  recordPreviewBinding,
  PREVIEW_SIGNING_SECRET_ENV,
} from '@/services/intake-preview-binding';
import type { IntakeRowInput } from '@/services/catalog-intake';
// Phase 5.1 (WS3): static imports (see
// tests/phase5-c1-intake-approve-route.test.ts) — the route-module
// transform cost lives in the collect phase, not inside a test's
// 5 s budget. vi.mock() calls below are hoisted above these
// imports, so the mocks still apply.
import { POST } from '@/app/api/v1/admin/intake/route';
import { POST as POSTPreview } from '@/app/api/v1/admin/ebay/preview/route';

const TEST_SECRET = 'test-preview-signing-secret-0123456789abcdef';
const FRESH_AT = new Date().toISOString();

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  db: {
    products: [] as Row[],
    merchant_products: [] as Row[],
    merchants: [{ id: 'm-ebay', slug: 'ebay', name: 'eBay' }] as Row[],
    currencies: [{ id: 'c-usd', code: 'USD' }] as Row[],
    retailers: [{ id: 'r-ebay', slug: 'ebay' }] as Row[],
    admin_audit_logs: [] as Row[],
    price_history: [] as Row[],
    // The durable bindings table (WS1 DDL §2(b), as applied).
    intake_preview_bindings: [] as Row[],
  },
  updates: [] as Array<{ table: string; patch: Row; filters: Array<{ op: string; column: string; value: unknown }> }>,
  deletes: [] as Array<{ table: string }>,
  // Switchable failure modes for the bindings table only.
  flags: {
    bindingsTableMissing: false,
    bindingsClaimError: false,
    bindingsInsertError: false,
    legacy045: false,
  },
  // Every query builder created against the bindings table.
  bindingsQueries: 0,
  client: null as unknown,
}));

vi.mock('@/lib/api/middleware', () => ({
  logApiRequest: () => {},
  requireAdmin: async () => ({ userId: 'admin-1' }),
  rateLimitResponse: async () => null,
  getClientIp: () => '1.2.3.4',
}));

vi.mock('@/lib/supabase/service', () => ({
  createSupabaseServiceClient: () => state.client,
}));

// The eBay search + daily budget are mocked (no network, no
// Redis); the preview route's real review / token / record path
// runs against the fake client below.
vi.mock('@/services/ebay-browse', () => ({
  isEbayConfigured: () => true,
  searchEbayListings: async () => ({
    ok: true,
    listings: [
      {
        itemId: '123456789',
        title: 'MacBook Air 13',
        price: 999,
        currency: 'USD',
        condition: null,
        itemWebUrl: 'https://www.ebay.com/itm/123456789',
        imageUrl: null,
        gtin: '719192194052',
      },
    ],
  }),
}));

vi.mock('@/services/ebay-budget', () => ({
  getEbayDailyBudget: async () => ({
    allowed: true,
    used: 1,
    remaining: 4499,
    limit: 4500,
    backend: 'db',
    dateKey: '2026-11-23',
  }),
  reserveEbayDailyCall: async () => ({
    allowed: true,
    used: 1,
    remaining: 4499,
    limit: 4500,
    backend: 'db',
    dateKey: '2026-11-23',
  }),
}));

function applyFilters(rows: Row[], f: {
  eq: Array<{ column: string; value: unknown }>;
  is: Array<{ column: string; value: unknown }>;
  ilike: Array<{ column: string; value: unknown }>;
  contains: { column: string; value: Record<string, unknown> } | null;
}): Row[] {
  return rows.filter((row) => {
    for (const { column, value } of f.eq) {
      if (row[column] !== value) return false;
    }
    for (const { column, value } of f.is) {
      if (value === null) {
        if (row[column] !== null && row[column] !== undefined) return false;
      } else if (row[column] !== value) return false;
    }
    for (const { column, value } of f.ilike) {
      const pattern = String(value).replace(/%/g, '').toLowerCase();
      const actual = String(row[column] ?? '').toLowerCase();
      if (pattern === '') continue;
      if (String(value).includes('%')) {
        if (!actual.includes(pattern)) return false;
      } else if (actual !== pattern) return false;
    }
    if (f.contains) {
      const details = row[f.contains.column] as Record<string, unknown> | undefined;
      for (const [k, v] of Object.entries(f.contains.value)) {
        if (!details || details[k] !== v) return false;
      }
    }
    return true;
  });
}

/** True when an insert payload carries a migration-045 column. */
function hasVerificationColumns(payload: Row): boolean {
  return (
    'status' in payload ||
    'price_source' in payload ||
    'price_verification_status' in payload
  );
}

function buildFakeService() {
  const makeBuilder = (table: string) => {
    if (table === 'intake_preview_bindings') state.bindingsQueries += 1;
    const filters = {
      eq: [] as Array<{ column: string; value: unknown }>,
      is: [] as Array<{ column: string; value: unknown }>,
      ilike: [] as Array<{ column: string; value: unknown }>,
      contains: null as { column: string; value: Record<string, unknown> } | null,
    };
    let inserted: Row | null = null;
    let updated: Row | null = null;
    let deleted = false;
    let selectCalled = false;
    const chain: Record<string, unknown> = {};
    chain.select = () => {
      selectCalled = true;
      return chain;
    };
    chain.eq = (column: string, value: unknown) => {
      filters.eq.push({ column, value });
      return chain;
    };
    chain.is = (column: string, value: unknown) => {
      filters.is.push({ column, value });
      return chain;
    };
    chain.ilike = (column: string, value: unknown) => {
      filters.ilike.push({ column, value });
      return chain;
    };
    chain.order = () => chain;
    chain.limit = () => chain;
    chain.not = () => chain;
    chain.contains = (column: string, value: Record<string, unknown>) => {
      filters.contains = { column, value };
      return chain;
    };
    chain.insert = (payload: Row) => {
      inserted = payload;
      return chain;
    };
    chain.update = (payload: Row) => {
      updated = payload;
      return chain;
    };
    chain.delete = () => {
      deleted = true;
      return chain;
    };
    chain.maybeSingle = async () => {
      if (table === 'intake_preview_bindings' && state.flags.bindingsTableMissing) {
        return {
          data: null,
          error: { code: '42P01', message: 'relation "intake_preview_bindings" does not exist' },
        };
      }
      const rows = applyFilters((state.db as Record<string, Row[]>)[table] ?? [], filters);
      return { data: rows[0] ?? null, error: null };
    };
    chain.single = async () => {
      if (inserted) {
        // Legacy mode (045 unapplied): an insert carrying the
        // 045 columns fails with 42703, and the route retries
        // without them — the batch never fails over it.
        if (
          table === 'products' &&
          state.flags.legacy045 &&
          hasVerificationColumns(inserted)
        ) {
          return {
            data: null,
            error: { code: '42703', message: 'column "status" does not exist' },
          };
        }
        const rows = (state.db as Record<string, Row[]>)[table] ?? [];
        const id =
          table === 'products' ? `p-${state.db.products.length + 1}` : `id-${rows.length + 1}`;
        const recorded = { ...inserted, id };
        rows.push(recorded);
        return { data: { id }, error: null };
      }
      // Task 12 (F6/H-6): recordAdminAction re-verifies the admin
      // before writing — answer the `profiles` role read with an
      // admin row so the audit insert proceeds.
      if (table === 'profiles') {
        return {
          data: { role_id: 'role-admin', roles: { name: 'admin', permissions: ['*'] } },
          error: null,
        };
      }
      return { data: null, error: null };
    };
    chain.then = (
      resolve: (v: { data: Row[] | Row | null; error: unknown }) => void,
      _reject?: (e: unknown) => void
    ) => {
      // The bindings table's failure modes, in one place: a
      // missing table (42P01) on every operation, a failed
      // issue-time insert, a failed claim UPDATE.
      if (table === 'intake_preview_bindings') {
        if (state.flags.bindingsTableMissing) {
          resolve({
            data: null,
            error: { code: '42P01', message: 'relation "intake_preview_bindings" does not exist' },
          });
          return;
        }
        if (inserted) {
          if (state.flags.bindingsInsertError) {
            resolve({ data: null, error: { message: 'bindings insert boom' } });
            return;
          }
          state.db.intake_preview_bindings.push({ ...inserted });
          resolve({ data: null, error: null });
          return;
        }
        if (updated) {
          if (state.flags.bindingsClaimError) {
            resolve({ data: null, error: { code: 'XX000', message: 'connection failed' } });
            return;
          }
          // Atomic claim: the eq + is filters apply synchronously
          // (Postgres takes the row lock for the statement), so
          // two concurrent claims serialize — exactly one matches.
          const matched = applyFilters(state.db.intake_preview_bindings, filters);
          for (const row of matched) Object.assign(row, updated);
          resolve({ data: selectCalled ? matched : null, error: null });
          return;
        }
        resolve({
          data: applyFilters(state.db.intake_preview_bindings, filters),
          error: null,
        });
        return;
      }
      if (deleted) {
        state.deletes.push({ table });
        const rows = (state.db as Record<string, Row[]>)[table] ?? [];
        const kept = rows.filter((row) => {
          for (const { column, value } of filters.eq) {
            if (row[column] === value) return false;
          }
          return true;
        });
        (state.db as Record<string, Row[]>)[table] = kept;
        resolve({ data: null, error: null });
        return;
      }
      if (inserted) {
        if (
          table === 'merchant_products' &&
          state.flags.legacy045 &&
          hasVerificationColumns(inserted)
        ) {
          resolve({
            data: null,
            error: { code: '42703', message: 'column "price_verification_status" does not exist' },
          });
          return;
        }
        const rows = (state.db as Record<string, Row[]>)[table] ?? [];
        rows.push({ ...inserted });
        resolve({ data: null, error: null });
        return;
      }
      if (updated) {
        state.updates.push({ table, patch: updated, filters: [...filters.eq.map((f) => ({ op: 'eq', column: f.column, value: f.value }))] });
        const rows = (state.db as Record<string, Row[]>)[table] ?? [];
        const matched = applyFilters(rows, filters);
        for (const row of matched) {
          Object.assign(row, updated);
        }
        resolve({ data: selectCalled ? matched : null, error: null });
        return;
      }
      const rows = applyFilters((state.db as Record<string, Row[]>)[table] ?? [], filters);
      resolve({ data: rows, error: null });
    };
    return chain;
  };
  return { from: (table: string) => makeBuilder(table) };
}

state.client = buildFakeService() as never;

function ebayRow(over: Partial<IntakeRowInput> = {}): IntakeRowInput {
  return {
    rowNumber: 2,
    name: 'MacBook Air 13',
    slug: 'macbook-air-13',
    brand: 'Apple',
    category: 'Laptops',
    price: '999',
    currency: 'USD',
    merchant: 'ebay',
    gtin: '719192194052',
    sku: '123456789',
    listingUrl: 'https://www.ebay.com/itm/123456789',
    ...over,
  };
}

/** Issue a token over the exact rows AND record its binding row (what the preview route does). */
async function issueAndSeed(rows: IntakeRowInput[], fetchedAt = FRESH_AT) {
  const issued = issuePreviewToken({ source: 'ebay-browse-api', fetchedAt, rows });
  expect(issued.ok).toBe(true);
  if (!issued.ok) throw new Error('token issue failed in test setup');
  const recorded = await recordPreviewBinding(state.client as never, {
    jti: issued.jti,
    source: 'ebay-browse-api',
    fetchedAt,
    expiresAt: issued.expiresAt,
    rowsHash: canonicalPreviewRowsHash(rows),
    rowCount: rows.length,
    issuedBy: 'admin-1',
  });
  expect(recorded.ok).toBe(true);
  return issued;
}

function bindingRow(jti: string): Row | undefined {
  return state.db.intake_preview_bindings.find((r) => r.jti === jti);
}

// Phase 5.1 (WS3): in-flight POSTs, awaited in afterEach — see
// tests/phase5-c1-intake-approve-route.test.ts.
const pendingApprovals: Array<Promise<unknown>> = [];

async function postApprove(
  body: Record<string, unknown>,
  post: typeof POST = POST
) {
  const req = new NextRequest('http://localhost/api/v1/admin/intake', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const resPromise = post(req);
  pendingApprovals.push(resPromise);
  const res = await resPromise;
  const json = (await res.json()) as Record<string, unknown>;
  return { res, json, data: json.data as Record<string, unknown> | undefined };
}

function approveBody(
  rows: IntakeRowInput[],
  previewToken: string,
  fetchedAt = FRESH_AT
): Record<string, unknown> {
  return {
    action: 'approve',
    rows,
    includeRowNumbers: [],
    source: 'ebay-browse-api',
    fetchedAt,
    previewToken,
  };
}

async function postPreview(body: Record<string, unknown>) {
  const req = new NextRequest('http://localhost/api/v1/admin/ebay/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const resPromise = POSTPreview(req);
  pendingApprovals.push(resPromise);
  const res = await resPromise;
  const json = (await res.json()) as Record<string, unknown>;
  return { res, json, data: json.data as Record<string, unknown> | undefined };
}

const PREVIEW_ITEMS = [
  { itemId: '123456789', brand: 'Apple', category: 'Laptops', slug: 'macbook-air-13' },
];

describe('Phase 5.5 Task D — atomic DB claim for preview bindings', () => {
  beforeEach(() => {
    process.env[PREVIEW_SIGNING_SECRET_ENV] = TEST_SECRET;
    state.db.products = [];
    state.db.merchant_products = [];
    state.db.admin_audit_logs = [];
    state.db.price_history = [];
    state.db.intake_preview_bindings = [];
    state.updates = [];
    state.deletes = [];
    state.flags.bindingsTableMissing = false;
    state.flags.bindingsClaimError = false;
    state.flags.bindingsInsertError = false;
    state.flags.legacy045 = false;
    state.bindingsQueries = 0;
  });

  afterEach(async () => {
    // WS3: quiesce any in-flight POST before the next test's
    // beforeEach resets the shared mock state.
    await Promise.allSettled(pendingApprovals.splice(0));
    delete process.env[PREVIEW_SIGNING_SECRET_ENV];
  });

  it('replayed token: a second application instance is blocked by the DB claim, not memory', async () => {
    const rows = [ebayRow()];
    const issued = await issueAndSeed(rows);
    const first = await postApprove(approveBody(rows, issued.token));
    expect(first.res.status).toBe(200);
    expect(state.db.products).toHaveLength(1);
    // The claim burned the token durably at reserve time.
    expect(bindingRow(issued.jti)?.consumed_at).toBeTruthy();

    // Second instance, function level: a fresh memory store and
    // NO memory state at all — the claim function alone must
    // refuse the replay. (The memory store is never consulted
    // by the claim; the fresh store below proves the point: it
    // has never seen this token, yet the claim still refuses.)
    const instanceBStore = createMemoryPreviewConsumptionStore();
    expect(instanceBStore.isConsumed(issued.jti)).toBe(false);
    const secondClaim = await claimPreviewBindingConsumed(
      state.client as never,
      issued.jti
    );
    expect(secondClaim).toEqual({ claimed: false, reason: 'already-consumed' });

    // Second instance, route level: a fresh route module (fresh
    // in-process memory store) plus an audit log cleared to
    // simulate the race window where the first approve's audit
    // row has not landed yet — the ONLY thing that can still
    // block the replay is the DB claim.
    state.db.admin_audit_logs = [];
    vi.resetModules();
    const { POST: secondInstancePOST } = await import('@/app/api/v1/admin/intake/route');
    const second = await postApprove(approveBody(rows, issued.token), secondInstancePOST);
    expect(second.res.status).toBe(400);
    expect(JSON.stringify(second.json)).toContain('already-consumed');
    expect(state.db.products).toHaveLength(1);
    expect(state.db.merchant_products).toHaveLength(1);
  });

  it('two approves racing the same token: exactly one claims, the other is 400', async () => {
    const rows = [ebayRow()];
    const issued = await issueAndSeed(rows);
    const [first, second] = await Promise.all([
      postApprove(approveBody(rows, issued.token)),
      postApprove(approveBody(rows, issued.token)),
    ]);
    const statuses = [first.res.status, second.res.status].sort();
    expect(statuses).toEqual([200, 400]);
    const loser = first.res.status === 400 ? first : second;
    expect(JSON.stringify(loser.json)).toContain('already-consumed');
    expect(state.db.products).toHaveLength(1);
    expect(state.db.merchant_products).toHaveLength(1);
    expect(bindingRow(issued.jti)?.consumed_at).toBeTruthy();
  });

  it('expired token → 400, NOTHING inserted, the claim is never attempted', async () => {
    const rows = [ebayRow()];
    const issued = issuePreviewToken({
      source: 'ebay-browse-api',
      fetchedAt: FRESH_AT,
      rows,
      now: new Date(Date.now() - 31 * 60_000),
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) throw new Error('token issue failed in test setup');
    const recorded = await recordPreviewBinding(state.client as never, {
      jti: issued.jti,
      source: 'ebay-browse-api',
      fetchedAt: FRESH_AT,
      expiresAt: issued.expiresAt,
      rowsHash: canonicalPreviewRowsHash(rows),
      rowCount: rows.length,
      issuedBy: 'admin-1',
    });
    expect(recorded.ok).toBe(true);
    const queriesBefore = state.bindingsQueries;
    const { res, json } = await postApprove(approveBody(rows, issued.token));
    expect(res.status).toBe(400);
    expect(JSON.stringify(json)).toContain('expired-preview');
    expect(state.db.products).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
    // Verify rejects before the claim: no bindings-table query
    // ran during the approve, and the token is not burned.
    expect(state.bindingsQueries).toBe(queriesBefore);
    expect(bindingRow(issued.jti)?.consumed_at).toBeNull();
  });

  it('fabricated price → 400 rows-mismatch, NOTHING inserted, the token is not burned', async () => {
    const rows = [ebayRow()];
    const issued = await issueAndSeed(rows);
    const queriesBefore = state.bindingsQueries;
    const { res, json } = await postApprove(
      approveBody([ebayRow({ price: '1' })], issued.token)
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(json)).toContain('rows-mismatch');
    expect(state.db.products).toHaveLength(0);
    expect(state.db.merchant_products).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
    // A rejected token is not burned: the claim never ran and
    // consumed_at stays NULL — the admin can re-approve the
    // correct rows with a fresh preview.
    expect(state.bindingsQueries).toBe(queriesBefore);
    expect(bindingRow(issued.jti)?.consumed_at).toBeNull();
  });

  it('no signing secret → fail-closed interim: eBay approve inserts UNVERIFIED, no claim attempted', async () => {
    delete process.env[PREVIEW_SIGNING_SECRET_ENV];
    const rows = [ebayRow()];
    const { res, data } = await postApprove({
      action: 'approve',
      rows,
      includeRowNumbers: [],
      source: 'ebay-browse-api',
      fetchedAt: FRESH_AT,
    });
    expect(res.status).toBe(200);
    expect(data?.inserted).toEqual(['macbook-air-13']);
    expect((data?.previewBinding as Record<string, unknown>)?.status).toBe(
      'unavailable-no-signing-secret'
    );
    expect(state.db.products[0]?.price_verification_status).toBe('unverified');
    expect(
      state.updates.filter((u) => u.patch.price_verification_status === 'verified')
    ).toHaveLength(0);
    expect(state.bindingsQueries).toBe(0);
  });

  it('bindings table missing (42P01) → 503, NOTHING inserted, no silent downgrade to memory-only', async () => {
    // The DDL has not been applied: the preview route could not
    // have recorded a row, so no seed — the token below is a
    // correctly signed token whose claim must fail CLOSED.
    const rows = [ebayRow()];
    const issued = issuePreviewToken({ source: 'ebay-browse-api', fetchedAt: FRESH_AT, rows });
    expect(issued.ok).toBe(true);
    if (!issued.ok) throw new Error('token issue failed in test setup');
    state.flags.bindingsTableMissing = true;
    const { res, json } = await postApprove(approveBody(rows, issued.token));
    expect(res.status).toBe(503);
    expect(JSON.stringify(json)).toContain('bindings-table-missing');
    expect(state.db.products).toHaveLength(0);
    expect(state.db.merchant_products).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it('valid token, no binding row → 400 binding-not-recorded, NOTHING inserted', async () => {
    // A correctly signed token the preview route never recorded
    // (tampering, or issued before the wiring deploy): the claim
    // must reject it, not fall back to memory-only consumption.
    const rows = [ebayRow()];
    const issued = issuePreviewToken({ source: 'ebay-browse-api', fetchedAt: FRESH_AT, rows });
    expect(issued.ok).toBe(true);
    if (!issued.ok) throw new Error('token issue failed in test setup');
    const { res, json } = await postApprove(approveBody(rows, issued.token));
    expect(res.status).toBe(400);
    expect(JSON.stringify(json)).toContain('binding-not-recorded');
    expect(state.db.products).toHaveLength(0);
    expect(state.db.merchant_products).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it('database error during the claim → 503 claim-unavailable, NOTHING inserted', async () => {
    const rows = [ebayRow()];
    const issued = await issueAndSeed(rows);
    state.flags.bindingsClaimError = true;
    const { res, json } = await postApprove(approveBody(rows, issued.token));
    expect(res.status).toBe(503);
    expect(JSON.stringify(json)).toContain('claim-unavailable');
    expect(state.db.products).toHaveLength(0);
    expect(state.db.merchant_products).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
    // The claim failed, so the token is NOT burned — the admin
    // retries after the database recovers.
    expect(bindingRow(issued.jti)?.consumed_at).toBeNull();
  });

  it('preview binding insert fails → the preview returns WITHOUT a token', async () => {
    state.flags.bindingsInsertError = true;
    const { res, data } = await postPreview({ q: 'macbook air', items: PREVIEW_ITEMS });
    expect(res.status).toBe(200);
    expect((data?.previewBinding as Record<string, unknown>)?.status).toBe(
      'binding-record-failed'
    );
    expect(data?.previewToken).toBeUndefined();
    expect(state.db.intake_preview_bindings).toHaveLength(0);
    // The listings + review still come back — only the token is
    // withheld, exactly as the no-secret response does.
    expect(data?.listings).toHaveLength(1);
  });

  it('valid token: claim succeeds → rows insert unverified-first → gate stamps both verified', async () => {
    const rows = [ebayRow()];
    const issued = await issueAndSeed(rows);
    const { res, data } = await postApprove(approveBody(rows, issued.token));
    expect(res.status).toBe(200);
    expect(data?.inserted).toEqual(['macbook-air-13']);
    expect((data?.previewBinding as Record<string, unknown>)?.status).toBe('verified');
    // The claim burned the token durably at reserve time.
    expect(bindingRow(issued.jti)?.consumed_at).toBeTruthy();
    // The rows were born unverified; the gate — and only the
    // gate — stamped them afterwards, at the token's signed
    // check time.
    const product = state.db.products[0]!;
    expect(product.price_verification_status).toBe('verified');
    expect(product.price_verified_at).toBe(FRESH_AT);
    const listing = state.db.merchant_products[0]!;
    expect(listing.price_verification_status).toBe('verified');
    expect(listing.price_verified_at).toBe(FRESH_AT);
    expect(listing.price_source).toBe('ebay-browse-api');
    expect(listing.last_synced_at).toBe(FRESH_AT);
    const verifiedUpdates = state.updates.filter(
      (u) => u.patch.price_verification_status === 'verified'
    );
    expect(verifiedUpdates).toHaveLength(2);
    expect(verifiedUpdates[0]?.table).toBe('products');
    expect(verifiedUpdates[1]?.table).toBe('merchant_products');
    const verdict = (data?.verification as Array<Record<string, unknown>>)?.[0];
    expect(verdict?.priceVerified).toBe(true);
    expect(data?.checkedAt).toBe(FRESH_AT);
  });

  it('migration 045 unapplied (legacy mode) → 200, rows stay UNVERIFIED, no 500', async () => {
    state.flags.legacy045 = true;
    const rows = [ebayRow()];
    const issued = await issueAndSeed(rows);
    const { res, data } = await postApprove(approveBody(rows, issued.token));
    expect(res.status).toBe(200);
    expect(data?.inserted).toEqual(['macbook-air-13']);
    expect(data?.publication).toBe('legacy-no-status-column');
    // In legacy mode the 045 columns do not exist, so the stored
    // rows carry NO verification status at all — 'unverified' is
    // the response verdict (priceVerified: false below), not a
    // value written to a column that is not there.
    expect('price_verification_status' in (state.db.products[0] ?? {})).toBe(false);
    expect('price_verification_status' in (state.db.merchant_products[0] ?? {})).toBe(false);
    expect(
      state.updates.filter((u) => u.patch.price_verification_status === 'verified')
    ).toHaveLength(0);
    // The claim still ran (the binding is durable even in
    // legacy mode); only the visible verified outcome is gated
    // by 045. NOTE on the design doc's wording: the route skips
    // the gate entirely in legacy mode, so the per-product
    // reason is 'gate-not-run' — 'legacy-columns-missing' is
    // what markProductVerified reports when the gate itself
    // hits a missing column, not what this route reports here.
    expect(bindingRow(issued.jti)?.consumed_at).toBeTruthy();
    const verdict = (data?.verification as Array<Record<string, unknown>>)?.[0];
    expect(verdict?.priceVerified).toBe(false);
    expect(verdict?.verificationReason).toBe('gate-not-run');
  });

  it('audit log and responses never contain the token value', async () => {
    const rows = [ebayRow()];
    const issued = await issueAndSeed(rows);
    const { res, json } = await postApprove(approveBody(rows, issued.token));
    expect(res.status).toBe(200);
    // The audit trail carries the token ID (the join key), never
    // the token itself — and neither does any response.
    const audit = state.db.admin_audit_logs.find(
      (r) => r.action === 'catalog_intake_approve'
    );
    expect(audit).toBeTruthy();
    const auditDetails = audit?.details as Record<string, unknown> | undefined;
    expect(auditDetails?.preview_token_id).toBe(issued.jti);
    expect(JSON.stringify(state.db.admin_audit_logs)).not.toContain(issued.token);
    expect(JSON.stringify(state.db.admin_audit_logs)).not.toContain(TEST_SECRET);
    expect(JSON.stringify(json)).not.toContain(issued.token);
    expect(JSON.stringify(json)).not.toContain(TEST_SECRET);
    // The binding row stores the id + binding facts only.
    const recorded = bindingRow(issued.jti)!;
    expect(JSON.stringify(recorded)).not.toContain(issued.token);
    expect(recorded.rows_hash).toBe(canonicalPreviewRowsHash(rows));
  });

  it('preview records the binding row at issue time, then issues the token', async () => {
    const { res, data } = await postPreview({ q: 'macbook air', items: PREVIEW_ITEMS });
    expect(res.status).toBe(200);
    expect(typeof data?.previewToken).toBe('string');
    expect(typeof data?.previewExpiresAt).toBe('string');
    // The token's own payload id is the recorded row's key.
    const token = String(data?.previewToken);
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString('utf8')
    ) as { jti: string };
    const recorded = bindingRow(payload.jti);
    expect(recorded).toBeTruthy();
    expect(recorded?.source).toBe('ebay-browse-api');
    expect(recorded?.fetched_at).toBe(data?.fetchedAt);
    expect(recorded?.expires_at).toBe(data?.previewExpiresAt);
    expect(recorded?.consumed_at).toBeNull();
    expect(recorded?.issued_by).toBe('admin-1');
    const responseRows = data?.rows as IntakeRowInput[];
    expect(recorded?.rows_hash).toBe(canonicalPreviewRowsHash(responseRows));
    expect(recorded?.row_count).toBe(responseRows.length);
  });
});
