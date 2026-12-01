/**
 * Phase 5, WS1 (C1) — intake approve route: binding enforcement.
 *
 * End-to-end proof at the route boundary (POST
 * /api/v1/admin/intake, action 'approve'):
 * - a valid signed token + a gate-passing row → BOTH the
 *   products rollup and the listing row are stamped 'verified'
 *   (and only by the gate, after unverified-first inserts);
 * - a tampered / expired / replayed token → 400, NOTHING is
 *   inserted (no verified stamp anywhere);
 * - no token, or no signing secret → 200, rows insert
 *   UNVERIFIED (fail-closed interim), no verified stamp, no
 *   live-check label.
 *
 * No DB, no network: the Supabase service client is faked with
 * an in-memory store (same chainable-builder shape the services
 * use). The signing secret is a test-only value.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  canonicalPreviewRowsHash,
  issuePreviewToken,
  recordPreviewBinding,
  PREVIEW_SIGNING_SECRET_ENV,
} from '@/services/intake-preview-binding';
import type { IntakeRowInput } from '@/services/catalog-intake';
// Phase 5.1: the route is imported STATICALLY (WS3 pattern —
// see tests/section17-stage-c.test.ts:38). It was a dynamic
// `await import(...)` inside postApprove, so the first test paid
// the whole route-module transform + evaluation cost inside its
// 5 s budget and timed out under load; the import promise then
// resolved AFTER the timeout and the leaked POST ran during the
// NEXT test, writing into its freshly-reset mock state (the
// expired-token test saw 1 update instead of 0). A static import
// moves that cost into the collect phase, which has no per-test
// timeout. vi.mock() calls below are hoisted above this import,
// so the mocks still apply exactly as before.
import { POST } from '@/app/api/v1/admin/intake/route';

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
    // Phase 5.5, Task D (C1) — the durable bindings table (WS1 DDL
    // §2(b), as applied in production). The fake claim reads/writes
    // it exactly like the real Supabase client path does.
    intake_preview_bindings: [] as Row[],
  },
  updates: [] as Array<{ table: string; patch: Row; filters: Array<{ op: string; column: string; value: unknown }> }>,
  deletes: [] as Array<{ table: string }>,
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
    const filters = {
      eq: [] as Array<{ column: string; value: unknown }>,
      is: [] as Array<{ column: string; value: unknown }>,
      ilike: [] as Array<{ column: string; value: unknown }>,
      contains: null as { column: string; value: Record<string, unknown> } | null,
    };
    let inserted: Row | null = null;
    let updated: Row | null = null;
    let deleted = false;
    // Phase 5.5, Task D (C1) — whether .select() followed a write:
    // the real client returns the updated rows for
    // update(...).select(...), which is exactly how the atomic
    // claim reads its result back. The fake mirrors that.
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
      resolve: (v: { data: Row[] | null; error: unknown }) => void,
      _reject?: (e: unknown) => void
    ) => {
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
        // Phase 5.5, Task D (C1): update(...).select(...) returns
        // the claimed rows (the atomic claim's 1-row / 0-row
        // signal); a bare update returns no data, as before.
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

// Phase 5.1 (WS3): in-flight approve POSTs, awaited in afterEach.
// Vitest does NOT cancel a timed-out test's async work — it keeps
// running. The shared mock state (`state` arrays) is reset in the
// next test's beforeEach, so a POST still running when its test
// ends would write into the NEXT test's arrays. Quiescing in
// afterEach — which runs before the next test's beforeEach —
// guarantees no POST outlives its test's cleanup. (The fake has
// no timers/network, so a POST settles in milliseconds once
// started; the only slow step was the route import, now static,
// so this is a backstop, not the primary fix.)
const pendingApprovals: Array<Promise<unknown>> = [];

async function postApprove(body: Record<string, unknown>) {
  const req = new NextRequest('http://localhost/api/v1/admin/intake', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  // WS3: track the POST so afterEach can quiesce it (see above).
  const resPromise = POST(req);
  pendingApprovals.push(resPromise);
  const res = await resPromise;
  const json = (await res.json()) as Record<string, unknown>;
  return { res, json, data: json.data as Record<string, unknown> | undefined };
}

// Phase 5.5, Task D (C1) — simulate the preview route's
// issue-time binding record: after issuing a token over the exact
// rows, the preview route records the binding row that the
// approve step's atomic claim will claim. A test that issues a
// token without seeding its binding row is a token the preview
// route could never have issued — the claim correctly rejects it.
async function seedBinding(
  issued: { jti: string; expiresAt: string },
  rows: IntakeRowInput[]
) {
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
}

describe('Phase 5 WS1 — intake approve route binding', () => {
  beforeEach(() => {
    process.env[PREVIEW_SIGNING_SECRET_ENV] = TEST_SECRET;
    state.db.products = [];
    state.db.merchant_products = [];
    state.db.admin_audit_logs = [];
    state.db.price_history = [];
    state.db.intake_preview_bindings = [];
    state.updates = [];
    state.deletes = [];
  });

  afterEach(async () => {
    // WS3: quiesce any in-flight POST before the next test's
    // beforeEach resets the shared mock state.
    await Promise.allSettled(pendingApprovals.splice(0));
    delete process.env[PREVIEW_SIGNING_SECRET_ENV];
  });

  it('valid token + gate-passing row → BOTH rows stamped verified by the gate (and only by the gate)', async () => {
    const rows = [ebayRow()];
    const issued = issuePreviewToken({ source: 'ebay-browse-api', fetchedAt: FRESH_AT, rows });
    expect(issued.ok).toBe(true);
    if (!issued.ok) throw new Error('token issue failed in test setup');
    await seedBinding(issued, rows);
    const { res, data } = await postApprove({
      action: 'approve',
      rows,
      includeRowNumbers: [],
      source: 'ebay-browse-api',
      fetchedAt: FRESH_AT,
      previewToken: issued.token,
    });
    expect(res.status).toBe(200);
    expect(data?.inserted).toEqual(['macbook-air-13']);
    expect((data?.previewBinding as Record<string, unknown>)?.status).toBe('verified');
    // The rows were born unverified: the product insert carries
    // no verified stamp — the gate confers it afterwards.
    const product = state.db.products[0]!;
    expect(product.price_verification_status).toBe('verified');
    expect(product.price_verified_at).toBe(FRESH_AT);
    const listing = state.db.merchant_products[0]!;
    expect(listing.price_verification_status).toBe('verified');
    expect(listing.price_verified_at).toBe(FRESH_AT);
    expect(listing.url).toBe('https://www.ebay.com/itm/123456789');
    expect(listing.price_source).toBe('ebay-browse-api');
    expect(listing.last_synced_at).toBe(FRESH_AT);
    // The gate wrote exactly two verified stamps (rollup +
    // listing), plus the publish flip — no other status writes.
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

  it('fabricated price → 400, NOTHING inserted, no verified stamp anywhere', async () => {
    const rows = [ebayRow()];
    const issued = issuePreviewToken({ source: 'ebay-browse-api', fetchedAt: FRESH_AT, rows });
    if (!issued.ok) throw new Error('token issue failed in test setup');
    const { res, json } = await postApprove({
      action: 'approve',
      rows: [ebayRow({ price: '1' })],
      includeRowNumbers: [],
      source: 'ebay-browse-api',
      fetchedAt: FRESH_AT,
      previewToken: issued.token,
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(json)).toContain('rows-mismatch');
    expect(state.db.products).toHaveLength(0);
    expect(state.db.merchant_products).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it('expired token → 400, NOTHING inserted', async () => {
    const rows = [ebayRow()];
    const issued = issuePreviewToken({
      source: 'ebay-browse-api',
      fetchedAt: FRESH_AT,
      rows,
      now: new Date(Date.now() - 31 * 60_000),
    });
    if (!issued.ok) throw new Error('token issue failed in test setup');
    const { res, json } = await postApprove({
      action: 'approve',
      rows,
      includeRowNumbers: [],
      source: 'ebay-browse-api',
      fetchedAt: FRESH_AT,
      previewToken: issued.token,
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(json)).toContain('expired-preview');
    expect(state.db.products).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it('replayed token → first approve 200, second approve 400, only one product inserted', async () => {
    const rows = [ebayRow()];
    const issued = issuePreviewToken({ source: 'ebay-browse-api', fetchedAt: FRESH_AT, rows });
    if (!issued.ok) throw new Error('token issue failed in test setup');
    await seedBinding(issued, rows);
    const first = await postApprove({
      action: 'approve',
      rows,
      includeRowNumbers: [],
      source: 'ebay-browse-api',
      fetchedAt: FRESH_AT,
      previewToken: issued.token,
    });
    expect(first.res.status).toBe(200);
    expect(state.db.products).toHaveLength(1);
    const second = await postApprove({
      action: 'approve',
      rows,
      includeRowNumbers: [],
      source: 'ebay-browse-api',
      fetchedAt: FRESH_AT,
      previewToken: issued.token,
    });
    expect(second.res.status).toBe(400);
    expect(JSON.stringify(second.json)).toContain('already-consumed');
    expect(state.db.products).toHaveLength(1);
    expect(state.db.merchant_products).toHaveLength(1);
  });

  it('no token (secret set) → 200, rows insert UNVERIFIED, no verified stamp, no live-check label', async () => {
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
    expect((data?.previewBinding as Record<string, unknown>)?.status).toBe('missing-token');
    const product = state.db.products[0]!;
    expect(product.price_verification_status).toBe('unverified');
    expect(product.price_verified_at).toBeNull();
    const listing = state.db.merchant_products[0]!;
    expect(listing.price_verification_status).toBe('unverified');
    expect(listing.price_source).toBe('manual-intake');
    expect(listing.last_synced_at).toBeUndefined();
    expect(
      state.updates.filter((u) => u.patch.price_verification_status === 'verified')
    ).toHaveLength(0);
    expect(data?.checkedAt).toBeUndefined();
    expect(String(data?.priceNote ?? '')).toContain('Unverified prices');
    expect(String(data?.priceNote ?? '')).not.toContain('Live eBay asking prices, checked');
    const verdict = (data?.verification as Array<Record<string, unknown>>)?.[0];
    expect(verdict?.priceVerified).toBe(false);
  });

  it('no signing secret → fail-closed interim: eBay approve inserts UNVERIFIED, never verified', async () => {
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
  });

  it('manual-intake approve is unchanged: UNVERIFIED, binding not-applicable', async () => {
    const rows = [
      {
        rowNumber: 2,
        name: 'MacBook Air 13',
        slug: 'macbook-air-13',
        brand: 'Apple',
        category: 'Laptops',
        price: '999',
        currency: 'USD',
        merchant: 'ebay',
        sku: '123456789',
        listingUrl: 'https://www.ebay.com/itm/123456789',
      },
    ];
    const { res, data } = await postApprove({
      action: 'approve',
      rows,
      includeRowNumbers: [],
    });
    expect(res.status).toBe(200);
    expect(data?.inserted).toEqual(['macbook-air-13']);
    expect((data?.previewBinding as Record<string, unknown>)?.status).toBe('not-applicable');
    expect(state.db.products[0]?.price_verification_status).toBe('unverified');
    expect(
      state.updates.filter((u) => u.patch.price_verification_status === 'verified')
    ).toHaveLength(0);
  });
});
