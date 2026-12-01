/**
 * Phase 5.6, Stream B (P2) — C1 open follow-ups from the Phase 5.5
 * post-completion reconciliation (D8 + D9).
 *
 * D8 — PGRST205 missing-table response. The code in
 * services/intake-preview-binding.ts special-cases Postgres
 * `42P01` ("undefined table") in claimPreviewBindingConsumed, but
 * the Supabase JS client talks to PostgREST, and PostgREST reports
 * a missing table as `PGRST205` ("Could not find the table
 * 'public.intake_preview_bindings' in the schema cache") — NOT
 * 42P01. So a genuinely missing bindings table in production
 * most likely surfaces as PGRST205, which falls through to the
 * generic `claim-unavailable` branch. These tests pin THAT exact
 * behaviour: the outcome class is identical (503, nothing
 * inserted, token not burned, no memory-only fallback) but the
 * reason label differs (`claim-unavailable`, NOT
 * `bindings-table-missing`) — so the admin sees the generic
 * "database error" message instead of the actionable "apply the
 * bindings DDL" message. No production code is changed here; if
 * the label matters, the minimal fix is one condition in
 * claimPreviewBindingConsumed (treat 'PGRST205' like '42P01' in
 * both the diagnostic-read and the atomic-UPDATE branches).
 *
 * D9 — invalid / non-UUID `issued_by`. The bindings DDL declares
 * `issued_by uuid NOT NULL`, and the preview route records
 * `auth.userId` as `issued_by`. The test fake enforces no types,
 * so the existing suites happily record the mock admin id
 * 'admin-1' — a value real Postgres rejects with `22P02`
 * ("invalid input syntax for type uuid"). These tests simulate
 * that DB rejection (the fake throws the 22P02 error the real DB
 * would) and pin the fail-closed outcome: the preview returns
 * WITHOUT a token (`binding-record-failed`), and a valid UUID
 * `issued_by` records normally. The assumption is documented:
 * the DB enforces the uuid type; the fake only simulates the
 * rejection. Real Supabase Auth user ids ARE uuids, so a real
 * admin's `issued_by` passes; the risk is only a non-uuid admin
 * identity (or a misconfigured auth mock) silently breaking
 * token issuance — fail-closed, never verified-by-accident.
 *
 * No DB, no network: the Supabase service client is faked with
 * an in-memory store (same chainable-builder shape as
 * tests/phase5-c1-db-claim.test.ts, copied here so this file is
 * self-contained), extended with switchable PGRST205 / 22P02
 * failure modes for the bindings table only. The eBay search +
 * budget are mocked; the signing secret is a test-only value.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  canonicalPreviewRowsHash,
  claimPreviewBindingConsumed,
  issuePreviewToken,
  recordPreviewBinding,
  PREVIEW_SIGNING_SECRET_ENV,
} from '@/services/intake-preview-binding';
import type { IntakeRowInput } from '@/services/catalog-intake';
// Phase 5.1 (WS3): static imports — the route-module transform
// cost lives in the collect phase, not inside a test's 5 s budget.
// vi.mock() calls below are hoisted above these imports, so the
// mocks still apply.
import { POST } from '@/app/api/v1/admin/intake/route';
import { POST as POSTPreview } from '@/app/api/v1/admin/ebay/preview/route';

const TEST_SECRET = 'test-preview-signing-secret-0123456789abcdef';
const FRESH_AT = new Date().toISOString();
/** A real-uuid admin id (what Supabase Auth actually issues). */
const UUID_ADMIN_ID = '123e4567-e89b-12d3-a456-426614174000';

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
    // D8: every bindings-table operation fails with PGRST205
    // (PostgREST "table not in schema cache" — the missing-table
    // variant the Supabase JS client actually surfaces).
    bindingsPgrst205: false,
    // D8, narrow variant: the diagnostic read succeeds, only
    // the atomic claim UPDATE fails with PGRST205.
    bindingsPgrst205ClaimOnly: false,
    // D9: the bindings insert fails with 22P02 — what real
    // Postgres returns for a non-uuid `issued_by` value.
    bindingsInsertUuidError: false,
  },
  // The admin id requireAdmin returns (default: the legacy
  // non-uuid mock id; tests set a real uuid where they need one).
  adminUserId: 'admin-1',
  // Every query builder created against the bindings table.
  bindingsQueries: 0,
  client: null as unknown,
}));

vi.mock('@/lib/api/middleware', () => ({
  logApiRequest: () => {},
  requireAdmin: async () => ({ userId: state.adminUserId }),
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
      if (table === 'intake_preview_bindings' && state.flags.bindingsPgrst205) {
        return {
          data: null,
          error: {
            code: 'PGRST205',
            message:
              "Could not find the table 'public.intake_preview_bindings' in the schema cache",
          },
        };
      }
      const rows = applyFilters((state.db as Record<string, Row[]>)[table] ?? [], filters);
      return { data: rows[0] ?? null, error: null };
    };
    chain.single = async () => {
      if (inserted) {
        const rows = (state.db as Record<string, Row[]>)[table] ?? [];
        const id =
          table === 'products' ? `p-${state.db.products.length + 1}` : `id-${rows.length + 1}`;
        const recorded = { ...inserted, id };
        rows.push(recorded);
        return { data: { id }, error: null };
      }
      return { data: null, error: null };
    };
    chain.then = (
      resolve: (v: { data: Row[] | Row | null; error: unknown }) => void,
      _reject?: (e: unknown) => void
    ) => {
      // The bindings table's failure modes, in one place.
      if (table === 'intake_preview_bindings') {
        if (state.flags.bindingsPgrst205) {
          resolve({
            data: null,
            error: {
              code: 'PGRST205',
              message:
                "Could not find the table 'public.intake_preview_bindings' in the schema cache",
            },
          });
          return;
        }
        if (inserted) {
          if (state.flags.bindingsInsertUuidError) {
            resolve({
              data: null,
              error: {
                code: '22P02',
                message: 'invalid input syntax for type uuid: "admin-1"',
              },
            });
            return;
          }
          state.db.intake_preview_bindings.push({ ...inserted });
          resolve({ data: null, error: null });
          return;
        }
        if (updated) {
          if (state.flags.bindingsPgrst205ClaimOnly) {
            resolve({
              data: null,
              error: {
                code: 'PGRST205',
                message:
                  "Could not find the table 'public.intake_preview_bindings' in the schema cache",
              },
            });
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
async function issueAndSeed(
  rows: IntakeRowInput[],
  fetchedAt = FRESH_AT,
  issuedBy = 'admin-1'
) {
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
    issuedBy,
  });
  expect(recorded.ok).toBe(true);
  return issued;
}

function bindingRow(jti: string): Row | undefined {
  return state.db.intake_preview_bindings.find((r) => r.jti === jti);
}

// Phase 5.1 (WS3): in-flight POSTs, awaited in afterEach.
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

describe('Phase 5.6 P2 — C1 open follow-ups: PGRST205 + non-UUID issued_by', () => {
  beforeEach(() => {
    process.env[PREVIEW_SIGNING_SECRET_ENV] = TEST_SECRET;
    state.db.products = [];
    state.db.merchant_products = [];
    state.db.admin_audit_logs = [];
    state.db.price_history = [];
    state.db.intake_preview_bindings = [];
    state.updates = [];
    state.deletes = [];
    state.flags.bindingsPgrst205 = false;
    state.flags.bindingsPgrst205ClaimOnly = false;
    state.flags.bindingsInsertUuidError = false;
    state.adminUserId = 'admin-1';
    state.bindingsQueries = 0;
  });

  afterEach(async () => {
    // WS3: quiesce any in-flight POST before the next test's
    // beforeEach resets the shared mock state.
    await Promise.allSettled(pendingApprovals.splice(0));
    delete process.env[PREVIEW_SIGNING_SECRET_ENV];
  });

  // --- D8: PGRST205 missing-table response ----------------------

  it('PGRST205 on the diagnostic read → claim-unavailable, NOT bindings-table-missing (function level)', async () => {
    // The table is missing from the PostgREST schema cache, so
    // the FIRST touch (the diagnostic read) already fails. The
    // code only special-cases 42P01, so PGRST205 lands in the
    // generic branch — same fail-closed class, different label.
    const rows = [ebayRow()];
    const issued = await issueAndSeed(rows);
    state.flags.bindingsPgrst205 = true;
    const result = await claimPreviewBindingConsumed(state.client as never, issued.jti);
    // The claim-unavailable return carries the error message
    // too — objectContaining, not toEqual, because the exact
    // message text is PostgREST's, not the code's.
    expect(result).toEqual(
      expect.objectContaining({ claimed: false, reason: 'claim-unavailable' })
    );
    if (result.claimed) throw new Error('expected the PGRST205 claim to fail closed');
    expect(result.error).toContain('schema cache');
    // The token is NOT burned: the claim never ran, so the admin
    // retries after the table exists.
    expect(bindingRow(issued.jti)?.consumed_at).toBeNull();
  });

  it('PGRST205 on the diagnostic read → 503 rejected-claim-unavailable at the route, nothing inserted', async () => {
    const rows = [ebayRow()];
    const issued = await issueAndSeed(rows);
    state.flags.bindingsPgrst205 = true;
    const { res, json } = await postApprove(approveBody(rows, issued.token));
    expect(res.status).toBe(503);
    expect(JSON.stringify(json)).toContain('rejected-claim-unavailable');
    // The label difference, pinned: a missing table via
    // PostgREST does NOT get the actionable
    // 'bindings-table-missing' reason (that label is 42P01-only),
    // so the admin sees the generic database-error message.
    expect(JSON.stringify(json)).not.toContain('bindings-table-missing');
    expect(state.db.products).toHaveLength(0);
    expect(state.db.merchant_products).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
    expect(bindingRow(issued.jti)?.consumed_at).toBeNull();
  });

  it('PGRST205 on the atomic UPDATE only (read succeeds) → claim-unavailable, token not burned', async () => {
    // The narrow variant: the table was in the schema cache for
    // the diagnostic read, then the UPDATE hit the missing-table
    // error. Same generic branch, same fail-closed outcome.
    const rows = [ebayRow()];
    const issued = await issueAndSeed(rows);
    state.flags.bindingsPgrst205ClaimOnly = true;
    const result = await claimPreviewBindingConsumed(state.client as never, issued.jti);
    expect(result).toEqual(
      expect.objectContaining({ claimed: false, reason: 'claim-unavailable' })
    );
    if (result.claimed) throw new Error('expected the PGRST205 claim to fail closed');
    expect(result.error).toContain('schema cache');
    expect(bindingRow(issued.jti)?.consumed_at).toBeNull();
  });

  it('PGRST205 on the preview insert → preview returns WITHOUT a token', async () => {
    // Issue time, not claim time: with the table missing from the
    // schema cache the preview route cannot record the binding
    // row, so no token is issued — exactly like the generic
    // insert-error case, but for the error code production will
    // most likely produce.
    state.flags.bindingsPgrst205 = true;
    const { res, data } = await postPreview({ q: 'macbook air', items: PREVIEW_ITEMS });
    expect(res.status).toBe(200);
    expect((data?.previewBinding as Record<string, unknown>)?.status).toBe(
      'binding-record-failed'
    );
    expect(data?.previewToken).toBeUndefined();
    expect(state.db.intake_preview_bindings).toHaveLength(0);
    // The listings + review still come back — only the token is
    // withheld.
    expect(data?.listings).toHaveLength(1);
  });

  // --- D9: invalid / non-UUID issued_by -------------------------

  it('valid UUID issued_by records normally (function level)', async () => {
    const rows = [ebayRow()];
    const issued = issuePreviewToken({ source: 'ebay-browse-api', fetchedAt: FRESH_AT, rows });
    expect(issued.ok).toBe(true);
    if (!issued.ok) throw new Error('token issue failed in test setup');
    const recorded = await recordPreviewBinding(state.client as never, {
      jti: issued.jti,
      source: 'ebay-browse-api',
      fetchedAt: FRESH_AT,
      expiresAt: issued.expiresAt,
      rowsHash: canonicalPreviewRowsHash(rows),
      rowCount: rows.length,
      issuedBy: UUID_ADMIN_ID,
    });
    expect(recorded).toEqual({ ok: true });
    expect(bindingRow(issued.jti)?.issued_by).toBe(UUID_ADMIN_ID);
  });

  it('valid UUID admin records the binding row at issue time (route level)', async () => {
    state.adminUserId = UUID_ADMIN_ID;
    const { res, data } = await postPreview({ q: 'macbook air', items: PREVIEW_ITEMS });
    expect(res.status).toBe(200);
    expect(typeof data?.previewToken).toBe('string');
    const token = String(data?.previewToken);
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString('utf8')
    ) as { jti: string };
    const recorded = bindingRow(payload.jti);
    expect(recorded).toBeTruthy();
    expect(recorded?.issued_by).toBe(UUID_ADMIN_ID);
  });

  it('DB rejects a non-UUID issued_by (22P02) → preview returns WITHOUT a token', async () => {
    // Real Postgres rejects 'admin-1' into a uuid column with
    // 22P02. The fake enforces no types, so this flag simulates
    // the rejection the real DB would produce. The preview route
    // treats ANY record failure as fail-closed: no token, and
    // the admin sees binding-record-failed.
    state.flags.bindingsInsertUuidError = true;
    const { res, data } = await postPreview({ q: 'macbook air', items: PREVIEW_ITEMS });
    expect(res.status).toBe(200);
    expect((data?.previewBinding as Record<string, unknown>)?.status).toBe(
      'binding-record-failed'
    );
    expect(data?.previewToken).toBeUndefined();
    expect(state.db.intake_preview_bindings).toHaveLength(0);
    expect(data?.listings).toHaveLength(1);
  });

  it('recordPreviewBinding surfaces a 22P02 insert rejection (function level)', async () => {
    state.flags.bindingsInsertUuidError = true;
    const rows = [ebayRow()];
    const issued = issuePreviewToken({ source: 'ebay-browse-api', fetchedAt: FRESH_AT, rows });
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
    expect(recorded.ok).toBe(false);
    if (recorded.ok) throw new Error('expected the 22P02 insert to fail');
    // recordPreviewBinding returns the error MESSAGE only — the
    // 22P02 code is dropped at this step, so the route's
    // binding-record-failed reason carries the message text
    // ("invalid input syntax for type uuid") but not the code.
    // That is the code's actual behaviour, pinned here.
    expect(recorded.error).toContain('invalid input syntax for type uuid');
  });
});
