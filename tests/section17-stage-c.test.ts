/**
 * Section 17, Stage C tests (items 14–18).
 *
 *  - 14: price-verification status fields (migration 045 + pure
 *    helpers + UI label rules + service mapping with 42703
 *    fallback while 045 is unapplied).
 *  - 15: approval/published status — intake approve inserts
 *    pending and flips to published; public query paths list
 *    published rows only (with 42703 fallback).
 *  - 16: price_history UNIQUE index lives in 045 (duplicate-
 *    guarded), NOT appended to 040 (whose header forbids it).
 *  - 17: services/pipeline/ caller decision + the
 *    refreshPricesViaPipeline wrapper (no-provider skip,
 *    per-product aggregation); the refresh route itself is NOT
 *    edited here (asserted by file).
 *  - 18: dedicated saved-searches page (file + wiring
 *    assertions; the component's own behaviour is covered by
 *    the Section 15 saved-searches tests).
 *
 * No DB, no network: Supabase clients are faked with the same
 * chainable-builder shape the services use.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
// Phase 5 WS3: the route is imported STATICALLY (was a dynamic
// `await import(...)` inside postApprove). The dynamic import put
// the whole route-module transform + evaluation (~2–5 s under
// CPU contention) inside the first approve test's 5 s budget, so
// that test timed out; the import promise then resolved AFTER
// the timeout and the leaked POST ran during the NEXT test,
// writing into its freshly-reset mock arrays (its guard saw the
// leaked row as a twin → inserted: []). A static import moves
// that cost into the collect phase, which has no per-test
// timeout. vi.mock() calls below are hoisted above this import,
// so the mocks still apply exactly as before.
import { POST } from '@/app/api/v1/admin/intake/route';
import {
  normalizePriceVerificationStatus,
  normalizeProductStatus,
  priceVerificationForIntakeSource,
  priceVerificationLabel,
} from '@/services/price-verification';
// Phase 5 (C1 reconciliation): the eBay approve test issues a
// REAL preview token (test-only secret) over the exact rows it
// approves — the bare client-carried fetchedAt that used to
// confer 'verified' is the C1 hole itself.
import {
  canonicalPreviewRowsHash,
  issuePreviewToken,
  recordPreviewBinding,
  PREVIEW_SIGNING_SECRET_ENV,
} from '@/services/intake-preview-binding';
import { getProducts, getProductBySlug, getLowestMerchantPrices } from '@/services/products';
import { getMerchantProducts } from '@/services/commerce';
import type { AnySupabaseClient } from '@/lib/supabase/types';

function readRepo(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), 'utf8');
}

const MIGRATION_045 =
  'supabase/migrations/20261112180000_045_catalog_verification_and_published_status.sql';
const MIGRATION_040 = 'supabase/migrations/20261112093000_040_price_refresh_runs.sql';

// ---------------------------------------------------------------------------
// Item 16 + 14/15 — migration 045 file assertions
// ---------------------------------------------------------------------------

describe('migration 045 — verification + published status (items 14–16)', () => {
  const sql = readRepo(MIGRATION_045);

  it('exists and is marked DO NOT APPLY YET (written, never applied)', () => {
    expect(existsSync(join(process.cwd(), MIGRATION_045))).toBe(true);
    expect(sql).toContain('DO NOT APPLY YET');
  });

  it('adds products.status with pending/published/rejected and a published default', () => {
    expect(sql).toMatch(/ALTER TABLE products ADD COLUMN status text/);
    expect(sql).toContain("CHECK (status IN ('pending', 'published', 'rejected'))");
    expect(sql).toMatch(/ADD COLUMN status text NOT NULL DEFAULT 'published'/);
  });

  it('adds price_verification_status + price_verified_at on products and merchant_products', () => {
    expect(sql).toMatch(/ALTER TABLE products ADD COLUMN price_verification_status text/);
    expect(sql).toMatch(/ALTER TABLE merchant_products ADD COLUMN price_verification_status text/);
    expect(sql).toMatch(/ALTER TABLE products ADD COLUMN price_verified_at timestamptz/);
    expect(sql).toMatch(/ALTER TABLE merchant_products ADD COLUMN price_verified_at timestamptz/);
    expect(sql).toContain(
      "CHECK (price_verification_status IN ('unverified', 'verified', 'stale'))"
    );
  });

  it('adds price_source on merchant_products only (no ambiguous product-level source, no is_live)', () => {
    expect(sql).toMatch(/ALTER TABLE merchant_products ADD COLUMN price_source text/);
    expect(sql).toContain(
      "CHECK (price_source IN ('manual-intake', 'ebay-browse-api', 'merchant-feed'))"
    );
    expect(sql).not.toMatch(/ADD COLUMN is_live/);
    expect(sql).not.toMatch(/ALTER TABLE products ADD COLUMN price_source/);
  });

  it('creates the price_history UNIQUE index duplicate-guarded, never unconditionally', () => {
    expect(sql).toContain('price_history_product_retailer_recorded_uidx');
    expect(sql).toMatch(/ON public\.price_history \(product_id, retailer_id, recorded_at\)/);
    // Guard: index only when no duplicate exists, else NOTICE.
    expect(sql).toMatch(/HAVING COUNT\(\*\) > 1/);
    expect(sql).toContain('RAISE NOTICE');
  });

  it('does NOT append the UNIQUE index to 040 (040’s own header forbids it)', () => {
    const sql040 = readRepo(MIGRATION_040);
    expect(sql040).toContain('No UNIQUE index on price_history is added here');
    expect(sql040).not.toContain('CREATE UNIQUE INDEX');
  });
});

// ---------------------------------------------------------------------------
// Item 14 — pure verification helpers
// ---------------------------------------------------------------------------

describe('price-verification helpers (item 14)', () => {
  it('manual-intake prices are unverified with no verified_at', () => {
    const v = priceVerificationForIntakeSource('manual-intake', '2026-11-12T00:00:00.000Z');
    expect(v).toEqual({
      priceVerificationStatus: 'unverified',
      priceSource: 'manual-intake',
      priceVerifiedAt: null,
    });
  });

  it('ebay-browse-api prices are verified with verified_at = approve time', () => {
    const at = '2026-11-12T18:00:00.000Z';
    const v = priceVerificationForIntakeSource('ebay-browse-api', at);
    expect(v).toEqual({
      priceVerificationStatus: 'verified',
      priceSource: 'ebay-browse-api',
      priceVerifiedAt: at,
    });
  });

  it('ebay-browse-api with no check date is unverified, never dateless-verified (C1)', () => {
    const v = priceVerificationForIntakeSource('ebay-browse-api', null);
    expect(v).toEqual({
      priceVerificationStatus: 'unverified',
      priceSource: 'ebay-browse-api',
      priceVerifiedAt: null,
    });
  });

  it('an unknown intake source throws instead of silently verifying', () => {
    expect(() =>
      priceVerificationForIntakeSource('some-feed' as never, '2026-11-12T00:00:00.000Z')
    ).toThrow(/Unknown intake source/);
  });

  it('labels never claim "live"; verified is the only checked claim', () => {
    const unverified = priceVerificationLabel('unverified', null);
    expect(unverified.text).toContain('Unverified price');
    expect(unverified.text).toContain('not checked live');
    expect(unverified.text).not.toMatch(/^Live /);
    expect(unverified.tone).toBe('muted');

    const verified = priceVerificationLabel('verified', 'Nov 12, 2026');
    expect(verified.text).toBe('Verified price — checked Nov 12, 2026');
    expect(verified.text).not.toContain('live');
    expect(verified.tone).toBe('ok');
    expect(verified.shortText).toBe('Verified price');

    const stale = priceVerificationLabel('stale', 'Nov 2, 2026');
    expect(stale.text).toContain('stale');
    expect(stale.tone).toBe('warn');
  });

  it('normalizers fail open honestly: unknown → unverified, unknown status → published', () => {
    expect(normalizePriceVerificationStatus('bogus')).toBe('unverified');
    expect(normalizePriceVerificationStatus(null)).toBe('unverified');
    expect(normalizePriceVerificationStatus('verified')).toBe('verified');
    expect(normalizeProductStatus(null)).toBe('published');
    expect(normalizeProductStatus('pending')).toBe('pending');
  });
});

// ---------------------------------------------------------------------------
// Items 14–15 — product query path (published-only + 42703 fallback)
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

function productRow(overrides: Partial<Row> = {}): Row {
  return {
    id: '1',
    name: 'MacBook Air 13',
    slug: 'macbook-air-13',
    description: 'Apple MacBook Air 13.',
    brand: 'Apple',
    category: 'Laptops',
    image_url: null,
    gtin: null,
    confidence_score: 100,
    data_freshness: '2026-11-02T07:13:52.000Z',
    status: 'published',
    price_verification_status: 'unverified',
    price_verified_at: null,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
    ...overrides,
  };
}

/**
 * Fake products client: applies .eq/.neq literally (PostgREST
 * semantics), projects only the selected columns (a legacy select
 * returns rows WITHOUT the 045 fields, the way PostgREST would),
 * and answers 42703 when the select list mentions a column the
 * `missingColumns` set names — i.e. the live table before
 * migration 045 is applied.
 */
function projectProductRows(rows: Row[], select: string): Row[] {
  if (select.includes('status')) return rows;
  return rows.map((r) => {
    const { status: _s, price_verification_status: _v, price_verified_at: _a, ...rest } = r;
    return rest;
  });
}

function fakeProductsClient(rows: Row[], missingColumns: string[] = []) {
  const calls: { select: string; eq: Array<[string, unknown]> }[] = [];
  return {
    calls,
    client: {
      from: () => {
        const state: { select: string; eq: Array<[string, unknown]>; neq: Array<[string, unknown]> } = {
          select: '',
          eq: [],
          neq: [],
        };
        const chain: Record<string, unknown> = {};
        chain.select = (cols: string) => {
          state.select = cols;
          return chain;
        };
        chain.is = () => chain;
        chain.neq = (col: string, value: unknown) => {
          state.neq.push([col, value]);
          return chain;
        };
        chain.eq = (col: string, value: unknown) => {
          state.eq.push([col, value]);
          return chain;
        };
        chain.or = () => chain;
        chain.order = () => chain;
        chain.range = () => chain;
        chain.maybeSingle = async () => {
          calls.push({ select: state.select, eq: [...state.eq] });
          if (missingColumns.some((c) => state.select.includes(c))) {
            return { data: null, error: { code: '42703', message: `column does not exist` } };
          }
          const found = projectProductRows(rows, state.select).filter((r) =>
            state.eq.every(([col, value]) => r[col] === value)
          ).filter((r) =>
            state.neq.every(([col, value]) => r[col] !== value)
          );
          return { data: found[0] ?? null, error: null };
        };
        chain.then = (resolve: (v: unknown) => void) => {
          calls.push({ select: state.select, eq: [...state.eq] });
          if (missingColumns.some((c) => state.select.includes(c))) {
            resolve({ data: null, error: { code: '42703', message: 'column does not exist' }, count: 0 });
            return;
          }
          const filtered = projectProductRows(rows, state.select).filter((r) =>
            state.eq.every(([col, value]) => r[col] === value)
          ).filter((r) =>
            state.neq.every(([col, value]) => r[col] !== value)
          );
          resolve({ data: filtered, error: null, count: filtered.length });
        };
        return chain;
      },
    } as unknown as AnySupabaseClient,
  };
}

describe('getProducts / getProductBySlug — published-only (item 15)', () => {
  it('excludes pending products from the list (query filter, honest count)', async () => {
    const pending = productRow({ id: '2', slug: 'pending-thing', name: 'Pending Thing', status: 'pending' });
    const { client } = fakeProductsClient([productRow(), pending]);
    const result = await getProducts(client, { pageSize: 100 });
    expect(result.products.map((p) => p.slug)).toEqual(['macbook-air-13']);
    expect(result.total).toBe(1);
  });

  it('maps the verification rollup onto the product', async () => {
    const verified = productRow({
      price_verification_status: 'verified',
      price_verified_at: '2026-11-12T10:00:00.000Z',
    });
    const { client } = fakeProductsClient([verified]);
    const [p] = (await getProducts(client)).products;
    expect(p?.status).toBe('published');
    expect(p?.priceVerificationStatus).toBe('verified');
    expect(p?.priceVerifiedAt).toBe('2026-11-12T10:00:00.000Z');
  });

  it('retries without the 045 columns on 42703 (migration unapplied) and still lists rows', async () => {
    const { client, calls } = fakeProductsClient([productRow()], ['status']);
    const result = await getProducts(client, { pageSize: 100 });
    expect(result.products.map((p) => p.slug)).toEqual(['macbook-air-13']);
    expect(result.total).toBe(1);
    // First attempt selected the new columns; the retry did not.
    expect(calls[0]?.select).toContain('status');
    expect(calls[1]?.select).not.toContain('status');
    // Pre-migration rows read as published + unverified.
    expect(result.products[0]?.status).toBe('published');
    expect(result.products[0]?.priceVerificationStatus).toBe('unverified');
  });

  it('getProductBySlug returns null for a pending slug', async () => {
    const pending = productRow({ slug: 'pending-thing', status: 'pending' });
    const { client } = fakeProductsClient([pending]);
    await expect(getProductBySlug(client, 'pending-thing')).resolves.toBeNull();
  });

  it('getProductBySlug retries on 42703 and finds the row', async () => {
    const { client } = fakeProductsClient([productRow()], ['status']);
    const product = await getProductBySlug(client, 'macbook-air-13');
    expect(product?.slug).toBe('macbook-air-13');
    expect(product?.status).toBe('published');
  });
});

// --- merchant price verification (item 14) ---------------------------------

function fakeMerchantClient(rows: Row[], missingColumns: string[] = [], merchants: Row[] = []) {
  const selects: string[] = [];
  return {
    selects,
    client: {
      from: (table: string) => {
        const state: { select: string } = { select: '' };
        const chain: Record<string, unknown> = {};
        chain.select = (cols: string) => {
          state.select = cols;
          return chain;
        };
        chain.in = () => chain;
        chain.is = () => chain;
        chain.eq = () => chain;
        chain.order = () => chain;
        chain.limit = () => chain;
        chain.then = (resolve: (v: unknown) => void) => {
          selects.push(state.select);
          // Phase 4 (security, M5): getMerchantProducts now reads
          // the merchants table for the Best Buy link-expiry slug
          // map — answer it from the seeded merchants.
          if (table === 'merchants') {
            resolve({ data: merchants, error: null });
            return;
          }
          if (missingColumns.some((c) => state.select.includes(c))) {
            resolve({ data: null, error: { code: '42703', message: 'column does not exist' } });
            return;
          }
          // PostgREST projection: a legacy select returns rows
          // WITHOUT the 045 verification fields.
          const out = state.select.includes('price_verification_status')
            ? rows
            : rows.map((r) => {
                const {
                  price_verification_status: _v,
                  price_source: _s,
                  price_verified_at: _a,
                  ...rest
                } = r;
                return rest;
              });
          resolve({ data: out, error: null });
        };
        return chain;
      },
    } as unknown as AnySupabaseClient,
  };
}

describe('merchant price verification mapping (item 14)', () => {
  const cheapestVerified: Row = {
    product_id: '1',
    merchant_id: 'm-amazon',
    price: 999,
    compare_at_price: 1099,
    in_stock: true,
    deleted_at: null,
    price_verification_status: 'verified',
    price_source: 'ebay-browse-api',
    price_verified_at: '2026-11-12T10:00:00.000Z',
  };

  it('getLowestMerchantPrices carries the cheapest listing’s verification', async () => {
    const { client } = fakeMerchantClient([cheapestVerified]);
    const prices = await getLowestMerchantPrices(client, ['1']);
    // H-06 Task 1: the result is per-currency now — this row
    // carries no currency_id, so its single entry is assumed USD
    // (the 'USD' code is the documented assumption, not a
    // recorded currency), with the original price intact.
    const entry = prices.get('1')?.cheapestByCurrency[0];
    expect(prices.get('1')?.cheapestByCurrency).toHaveLength(1);
    expect(entry?.price).toBe(999);
    expect(entry?.currencyCode).toBe('USD');
    expect(entry?.currencyAssumed).toBe(true);
    expect(entry?.priceVerificationStatus).toBe('verified');
    expect(entry?.priceSource).toBe('ebay-browse-api');
    expect(entry?.priceVerifiedAt).toBe('2026-11-12T10:00:00.000Z');
  });

  it('getLowestMerchantPrices retries without the 045 columns on 42703', async () => {
    const { client, selects } = fakeMerchantClient([cheapestVerified], ['price_verification_status']);
    const prices = await getLowestMerchantPrices(client, ['1']);
    const entry = prices.get('1')?.cheapestByCurrency[0];
    expect(entry?.price).toBe(999);
    // Phase 4 (price-source read-side hardening): the retry rows
    // carry NO provenance column, so the source reads as unknown
    // (undefined) — the old expectation ('manual-intake') asserted
    // a provenance the row never had. The status still fails
    // closed to 'unverified'.
    expect(entry?.priceVerificationStatus).toBe('unverified');
    expect(entry?.priceSource).toBeUndefined();
    // H-06 Task 1: getLowestMerchantPrices now queries the
    // `currencies` table FIRST, then the merchant query (full
    // columns, then the 42703 retry without them) — 3 selects.
    expect(selects).toHaveLength(3);
    expect(selects[0]).toBe('id, code');
    expect(selects[1]).toContain('price_verification_status');
    expect(selects[2]).not.toContain('price_verification_status');
  });

  it('getMerchantProducts maps verification and retries on 42703', async () => {
    const listing: Row = {
      id: 'mp-1',
      product_id: '1',
      merchant_id: 'm-amazon',
      merchant_sku: 'SKU-1',
      price: 999,
      compare_at_price: null,
      currency_id: null,
      availability: 'in_stock',
      url: null,
      shipping_cost: null,
      shipping_days: null,
      in_stock: true,
      stock_quantity: null,
      last_synced_at: null,
      price_verification_status: 'verified',
      price_source: 'ebay-browse-api',
      price_verified_at: '2026-11-12T10:00:00.000Z',
    };
    const { client } = fakeMerchantClient([listing]);
    const [mp] = await getMerchantProducts(client, '1');
    expect(mp?.priceVerificationStatus).toBe('verified');
    expect(mp?.priceSource).toBe('ebay-browse-api');

    const legacy = fakeMerchantClient([listing], ['price_verification_status']);
    const [mpLegacy] = await getMerchantProducts(legacy.client, '1');
    expect(mpLegacy?.priceVerificationStatus).toBe('unverified');
    // Phase 4 (price-source read-side hardening): the legacy rows
    // carry no provenance column, so the source is unknown
    // (undefined), never fabricated 'manual-intake' — same rule as
    // the getLowestMerchantPrices 42703 test above.
    expect(mpLegacy?.priceSource).toBeUndefined();
  });

  it('nulls an 8-day-old Best Buy link inside getMerchantProducts, price intact (M5)', async () => {
    // Phase 4 (security, M5): the 7-day link expiry used to live
    // only in the merchants API route. getMerchantProducts is the
    // single read choke point for every surface — the expiry
    // belongs here.
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    const listing: Row = {
      id: 'mp-1',
      product_id: '1',
      merchant_id: 'm-bestbuy',
      merchant_sku: '1234567',
      price: 949,
      compare_at_price: null,
      currency_id: null,
      availability: 'in_stock',
      url: 'https://www.bestbuy.com/site/example/1234567.p?skuId=1234567',
      shipping_cost: null,
      shipping_days: null,
      in_stock: true,
      stock_quantity: null,
      last_synced_at: eightDaysAgo,
      price_verification_status: 'unverified',
      price_source: 'merchant-feed',
      price_verified_at: null,
    };
    const { client } = fakeMerchantClient(
      [listing],
      [],
      [{ id: 'm-bestbuy', slug: 'best-buy' }]
    );
    const [mp] = await getMerchantProducts(client, '1');
    expect(mp?.url).toBeNull();
    expect(mp?.price).toBe(949);
  });

  it('keeps a fresh Best Buy link inside getMerchantProducts (M5)', async () => {
    const listing: Row = {
      id: 'mp-1',
      product_id: '1',
      merchant_id: 'm-bestbuy',
      merchant_sku: '1234567',
      price: 949,
      compare_at_price: null,
      currency_id: null,
      availability: 'in_stock',
      url: 'https://www.bestbuy.com/site/example/1234567.p?skuId=1234567',
      shipping_cost: null,
      shipping_days: null,
      in_stock: true,
      stock_quantity: null,
      last_synced_at: new Date().toISOString(),
      price_verification_status: 'unverified',
      price_source: 'merchant-feed',
      price_verified_at: null,
    };
    const { client } = fakeMerchantClient(
      [listing],
      [],
      [{ id: 'm-bestbuy', slug: 'best-buy' }]
    );
    const [mp] = await getMerchantProducts(client, '1');
    expect(mp?.url).toBe('https://www.bestbuy.com/site/example/1234567.p?skuId=1234567');
    expect(mp?.price).toBe(949);
  });
});

// ---------------------------------------------------------------------------
// Item 15 — intake approve: pending → published (route test)
// ---------------------------------------------------------------------------

const mockServiceState = vi.hoisted(() => ({
  productInserts: [] as Array<Record<string, unknown>>,
  merchantInserts: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
  // Phase 5 (reconciliation, C1): table-qualified update log.
  // The legacy `updates` array records only the patch, so the
  // products-rollup stamp and the merchant-row re-stamp (same
  // patch shape, different tables) are indistinguishable in it.
  // The gate writes both; this log lets the eBay test assert
  // each stamp against its table without changing `updates`.
  updateCalls: [] as Array<{
    table: string;
    patch: Record<string, unknown>;
    filters: Array<{ column: string; value: unknown }>;
  }>,
  deletes: [] as Array<Record<string, unknown>>,
  auditInserts: [] as Array<Record<string, unknown>>,
  failNewColumns: false,
  // Phase 4 (security, M4): force the merchant_products insert
  // to fail, to prove the approve cleans up the product row.
  failMerchantInsert: false,
  // Phase 4 (security, M6): force the audit-log insert to fail,
  // to prove the approve surfaces auditLogged:false.
  failAuditInsert: false,
  // Phase 4 (security, M8): a twin row that "appears" (a
  // concurrent approve) once a product insert has happened — the
  // post-insert re-guard must flag it.
  raceTwin: null as Record<string, unknown> | null,
  // Phase 5.5, Task D (C1) — the durable bindings table (WS1 DDL
  // §2(b), as applied in production): rows recorded at preview
  // issue time, claimed atomically at approve reserve time.
  bindings: [] as Array<Record<string, unknown>>,
  client: null as unknown,
}));

vi.mock('@/lib/api/middleware', () => ({
  logApiRequest: () => {},
  requireAdmin: async () => ({ userId: 'admin-1' }),
  rateLimitResponse: async () => null,
  getClientIp: () => '1.2.3.4',
}));

vi.mock('@/lib/supabase/service', () => ({
  createSupabaseServiceClient: () => mockServiceState.client,
}));

function buildFakeService() {
  const failNew = () => mockServiceState.failNewColumns;
  const hasNewColumns = (payload: Record<string, unknown>) =>
    'status' in payload || 'price_source' in payload || 'price_verification_status' in payload;

  const makeBuilder = (table: string) => {
    const state: {
      selectCols: string;
      inserted: Record<string, unknown> | null;
      updated: Record<string, unknown> | null;
      deleted: boolean;
      // Phase 4 (test quality, G): the dedupe guard trusts the
      // .eq() filter (it selects only `id` and never compares the
      // value in code), so this fake must apply eq faithfully —
      // otherwise a same-GTIN twin in the SAME approve batch is
      // invisible to the guard. Recorded here, applied in `then`.
      eqFilters: Array<{ column: string; value: unknown }>;
      // Phase 5.5, Task D (C1) — .is() filters, recorded so the
      // atomic claim's `.is('consumed_at', null)` is applied
      // faithfully on the bindings table. Other branches keep
      // ignoring them, exactly as before.
      isFilters: Array<{ column: string; value: unknown }>;
    } = { selectCols: '', inserted: null, updated: null, deleted: false, eqFilters: [], isFilters: [] };
    const chain: Record<string, unknown> = {};
    chain.select = (cols: string) => {
      state.selectCols = cols;
      return chain;
    };
    chain.limit = () => chain;
    // Phase 4 (security, M2): the dedupe brand scans order by
    // name — the fake must carry the chain method.
    chain.order = () => chain;
    chain.eq = (column: string, value: unknown) => {
      state.eqFilters.push({ column, value });
      return chain;
    };
    // Phase 4 (security, L5): findDuplicate filters
    // soft-deleted rows with .is('deleted_at', null).
    // Phase 5.5, Task D (C1): the filter is recorded (see
    // `isFilters` above); only the bindings branches apply it.
    chain.is = (column: string, value: unknown) => {
      state.isFilters.push({ column, value });
      return chain;
    };
    // Phase 5 (reconciliation, C1): the audit-log replay lookup
    // (isPreviewTokenConsumedInAuditLog) chains .contains() on
    // admin_audit_logs — a no-op filter here; the select below
    // returns [] (no prior approve), i.e. "not consumed".
    chain.contains = () => chain;
    // Phase 3 (G8): the intake guard runs findDuplicate against
    // this client (GTIN/slug legs use .limit(2), fuzzy legs use
    // ilike). No existing product in this fake, so both resolve
    // "no match" and the approve proceeds — exactly as before.
    chain.maybeSingle = async () => {
      // Phase 5.5, Task D (C1): the claim's diagnostic read
      // (.eq('jti', …).maybeSingle() on the bindings table) must
      // see the recorded row. Every other maybeSingle keeps
      // returning "no match", as before.
      if (table === 'intake_preview_bindings') {
        const row = mockServiceState.bindings.find((r) =>
          state.eqFilters.every((f) => r[f.column] === f.value)
        );
        return { data: row ?? null, error: null };
      }
      return { data: null, error: null };
    };
    chain.ilike = () => chain;
    chain.insert = (payload: Record<string, unknown>) => {
      state.inserted = payload;
      return chain;
    };
    chain.update = (payload: Record<string, unknown>) => {
      state.updated = payload;
      return chain;
    };
    chain.delete = () => {
      state.deleted = true;
      return chain;
    };
    chain.single = async () => {
      if (state.inserted) {
        // A failed insert records NOTHING — the row never existed.
        // (Phase 4, G: the products select now returns inserted
        // rows, so a failed attempt left in the list would look
        // like a real twin to the next guard.)
        if (failNew() && hasNewColumns(state.inserted)) {
          return { data: null, error: { code: '42703', message: 'column "status" does not exist' } };
        }
        // Phase 4 (test quality, G): sequential ids — a batch
        // approve inserts several products and the guard must tell
        // them apart (exclude-self by id in the re-guard).
        const insertedId =
          table === 'products' ? `p-${mockServiceState.productInserts.length + 1}` : 'p-1';
        const recorded = { ...state.inserted, id: insertedId };
        if (table === 'products') mockServiceState.productInserts.push(recorded);
        if (table === 'merchant_products') mockServiceState.merchantInserts.push(state.inserted);
        if (table === 'admin_audit_logs') mockServiceState.auditInserts.push(state.inserted);
        // Phase 5.5, Task D (C1): a binding row recorded at issue
        // time (recordPreviewBinding awaits the insert via `then`
        // in practice; single() is covered for completeness).
        if (table === 'intake_preview_bindings') mockServiceState.bindings.push(state.inserted);
        return { data: { id: insertedId }, error: null };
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
    chain.then = (resolve: (v: unknown) => void) => {
      if (state.deleted) {
        mockServiceState.deletes.push({ table });
        resolve({ data: null, error: null });
        return;
      }
      if (state.inserted) {
        // Phase 4 (security, M6): the audit insert fails — the
        // route must surface auditLogged:false, not 500.
        if (table === 'admin_audit_logs' && mockServiceState.failAuditInsert) {
          resolve({ data: null, error: { message: 'audit insert boom' } });
          return;
        }
        if (
          table === 'merchant_products' &&
          mockServiceState.failMerchantInsert
        ) {
          resolve({ data: null, error: { code: '23505', message: 'duplicate key value' } });
          return;
        }
        if (failNew() && hasNewColumns(state.inserted)) {
          resolve({ data: null, error: { code: '42703', message: 'column does not exist' } });
          return;
        }
        // A failed insert records NOTHING (see single() above).
        if (table === 'products') mockServiceState.productInserts.push(state.inserted);
        if (table === 'merchant_products') mockServiceState.merchantInserts.push(state.inserted);
        if (table === 'admin_audit_logs') mockServiceState.auditInserts.push(state.inserted);
        // Phase 5.5, Task D (C1): the issue-time binding record.
        if (table === 'intake_preview_bindings') mockServiceState.bindings.push(state.inserted);
        resolve({ data: null, error: null });
        return;
      }
      if (state.updated) {
        // Phase 5.5, Task D (C1): the atomic claim's UPDATE on
        // the bindings table. It applies the eq + is filters
        // (jti + consumed_at IS NULL) atomically — exactly one
        // concurrent claim matches — and returns the claimed rows
        // when .select() followed the update. It is deliberately
        // NOT recorded in `updates`/`updateCalls`: the eBay test
        // asserts those logs equal exactly the gate stamps + the
        // publish flip, and the claim is not a verification stamp.
        if (table === 'intake_preview_bindings') {
          const matched = mockServiceState.bindings.filter((row) =>
            state.eqFilters.every((f) => row[f.column] === f.value) &&
            state.isFilters.every((f) =>
              f.value === null ? row[f.column] === null || row[f.column] === undefined : row[f.column] === f.value
            )
          );
          for (const row of matched) Object.assign(row, state.updated);
          resolve({ data: state.selectCols ? matched : null, error: null });
          return;
        }
        mockServiceState.updates.push(state.updated);
        // Phase 5 (reconciliation, C1): table-qualified copy —
        // see the `updateCalls` note on mockServiceState.
        mockServiceState.updateCalls.push({
          table,
          patch: state.updated,
          filters: [...state.eqFilters],
        });
        resolve({ data: null, error: null });
        return;
      }
      // loadCatalogContext selects.
      if (table === 'merchants') {
        // Phase 5 (reconciliation, C1): the eBay merchant must
        // exist for the eBay approve test — review resolves the
        // row's merchant to an id, and the gate reads the
        // merchant slug back by id. The .eq() filter is applied
        // (the gate selects by id); with no filter both rows are
        // returned, as loadCatalogContext expects.
        const merchantRows = [
          { id: 'm-1', slug: 'amazon', name: 'Amazon' },
          { id: 'm-ebay', slug: 'ebay', name: 'eBay' },
        ];
        const rows = merchantRows.filter((row) =>
          state.eqFilters.every(
            (f) => (row as Record<string, unknown>)[f.column] === f.value
          )
        );
        resolve({ data: rows, error: null });
        return;
      }
      if (table === 'currencies') {
        resolve({ data: [{ id: 'c-1', code: 'USD' }], error: null });
        return;
      }
      // Phase 5 (reconciliation, C1): the 9-point gate
      // (loadGateInput in services/price-verification.ts) reads
      // the just-inserted listing rows back by product_id — the
      // fake must return them, filtered by the recorded .eq()
      // calls, exactly like the products branch below. No other
      // approve-flow read touches merchant_products (the
      // identity guard reads products only), so this branch is
      // gate-only in practice.
      if (table === 'merchant_products') {
        const rows = mockServiceState.merchantInserts.filter((row) =>
          state.eqFilters.every((f) => (row as Record<string, unknown>)[f.column] === f.value)
        );
        resolve({ data: rows, error: null });
        return;
      }
      // Phase 4 (security, M8): once a product insert has
      // happened, a concurrent twin is visible to product
      // queries — the post-insert re-guard must see it.
      if (
        table === 'products' &&
        mockServiceState.raceTwin &&
        mockServiceState.productInserts.length > 0
      ) {
        resolve({ data: [mockServiceState.raceTwin], error: null });
        return;
      }
      // Phase 4 (test quality, G): a plain products select
      // returns the rows inserted so far in this test, filtered
      // by the recorded .eq() calls — the dedupe guard's GTIN /
      // slug legs trust that filter. No eq filters (fuzzy legs,
      // catalog snapshot) → all inserted rows; the guard compares
      // names in code for those legs.
      if (table === 'products') {
        const rows = mockServiceState.productInserts.filter((row) =>
          state.eqFilters.every((f) => (row as Record<string, unknown>)[f.column] === f.value)
        );
        resolve({ data: rows, error: null });
        return;
      }
      resolve({ data: [], error: null });
    };
    return chain;
  };
  return { from: (table: string) => makeBuilder(table) };
}

mockServiceState.client = buildFakeService() as never;

// Phase 5 WS3: in-flight approve POSTs, awaited in afterEach.
// Vitest does NOT cancel a timed-out test's async work — it
// keeps running. The shared mock state (mockServiceState arrays)
// is reset in the next test's beforeEach, so a POST that is
// still running when its test ends would write into the NEXT
// test's arrays. Quiescing here — afterEach runs before the
// next test's beforeEach — guarantees no POST outlives its
// test's cleanup. (The fake has no timers/network, so a POST
// always settles in milliseconds once started; the only slow
// step was the route import, now static — see the import note
// above — so this is a backstop, not the primary fix.)
const pendingApprovals: Array<Promise<unknown>> = [];

describe('intake approve — pending → published (item 15)', () => {
  beforeEach(() => {
    mockServiceState.productInserts = [];
    mockServiceState.merchantInserts = [];
    mockServiceState.updates = [];
    mockServiceState.updateCalls = [];
    mockServiceState.deletes = [];
    mockServiceState.auditInserts = [];
    mockServiceState.bindings = [];
    mockServiceState.failNewColumns = false;
    mockServiceState.failMerchantInsert = false;
    mockServiceState.failAuditInsert = false;
    mockServiceState.raceTwin = null;
  });

  afterEach(async () => {
    await Promise.allSettled(pendingApprovals.splice(0));
  });

  const approveBody = (source?: string, fetchedAt?: string) => ({
    action: 'approve',
    ...(source ? { source } : {}),
    ...(fetchedAt ? { fetchedAt } : {}),
    rows: [
      {
        rowNumber: 2,
        name: 'MacBook Air 13',
        slug: 'macbook-air-13',
        brand: 'Apple',
        category: 'Laptops',
        price: '999',
        currency: 'USD',
        merchant: 'amazon',
      },
    ],
    includeRowNumbers: [],
  });

  async function postApprove(source?: string, fetchedAt?: string, customBody?: Record<string, unknown>) {
    const req = new NextRequest('http://localhost/api/v1/admin/intake', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(customBody ?? approveBody(source, fetchedAt)),
    });
    // WS3: track the POST so afterEach can quiesce it (see above).
    const resPromise = POST(req);
    pendingApprovals.push(resPromise);
    const res = await resPromise;
    return { res, body: (await res.json()) as Record<string, unknown> };
  }

  it('inserts as pending + unverified, then flips to published', async () => {
    const { res, body } = await postApprove();
    expect(res.status).toBe(200);
    expect((body.data as Record<string, unknown>).inserted).toEqual(['macbook-air-13']);
    expect((body.data as Record<string, unknown>).publication).toBe('pending-then-published');

    expect(mockServiceState.productInserts).toHaveLength(1);
    expect(mockServiceState.productInserts[0]?.status).toBe('pending');
    expect(mockServiceState.productInserts[0]?.price_verification_status).toBe('unverified');
    expect(mockServiceState.productInserts[0]?.price_verified_at).toBeNull();

    expect(mockServiceState.merchantInserts).toHaveLength(1);
    expect(mockServiceState.merchantInserts[0]?.price_verification_status).toBe('unverified');
    expect(mockServiceState.merchantInserts[0]?.price_source).toBe('manual-intake');

    expect(mockServiceState.updates).toEqual([{ status: 'published' }]);
  });

  it('eBay source inserts verified with verified_at stamped', async () => {
    // Phase 5 (C1 reconciliation): the bare client-carried
    // fetchedAt that used to confer 'verified' is the C1 hole
    // itself — approve now trusts only a server-signed preview
    // token over the EXACT rows sent. This test issues a real
    // token (test-only secret, never a real credential) over the
    // exact approve rows and expects the 9-point gate — and only
    // the gate — to stamp 'verified', at the token's signed check
    // time. The rows are born UNVERIFIED (unverified-first
    // insert); the stamp arrives as gate updates afterwards, so
    // the verified assertions below read the gate's writes
    // (table-qualified `updateCalls`), not the insert payload.
    const testSecret = 'test-preview-signing-secret-0123456789abcdef';
    process.env[PREVIEW_SIGNING_SECRET_ENV] = testSecret;
    try {
      const fetchedAt = new Date().toISOString();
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
          gtin: '719192194052',
          sku: '123456789',
          listingUrl: 'https://www.ebay.com/itm/123456789',
        },
      ];
      const issued = issuePreviewToken({ source: 'ebay-browse-api', fetchedAt, rows });
      expect(issued.ok).toBe(true);
      if (!issued.ok) throw new Error('token issue failed in test setup');
      // Phase 5.5, Task D (C1): the preview route records the
      // binding row at issue time — the approve step's atomic
      // claim needs it. Without this seed the claim correctly
      // rejects the token as not-recorded.
      const recorded = await recordPreviewBinding(mockServiceState.client as never, {
        jti: issued.jti,
        source: 'ebay-browse-api',
        fetchedAt,
        expiresAt: issued.expiresAt,
        rowsHash: canonicalPreviewRowsHash(rows),
        rowCount: rows.length,
        issuedBy: 'admin-1',
      });
      expect(recorded.ok).toBe(true);
      const { res, body } = await postApprove(undefined, undefined, {
        action: 'approve',
        rows,
        includeRowNumbers: [],
        source: 'ebay-browse-api',
        fetchedAt,
        previewToken: issued.token,
      });
      expect(res.status).toBe(200);
      const data = body.data as Record<string, unknown>;
      expect(data.inserted).toEqual(['macbook-air-13']);
      expect((data.previewBinding as Record<string, unknown>)?.status).toBe('verified');
      expect(data.checkedAt).toBe(fetchedAt);
      const verdict = (data.verification as Array<Record<string, unknown>>)?.[0];
      expect(verdict?.priceVerified).toBe(true);

      // Unverified-first: neither insert carries a verified stamp.
      expect(mockServiceState.productInserts[0]?.price_verification_status).toBe('unverified');
      expect(mockServiceState.productInserts[0]?.price_verified_at).toBeNull();
      expect(mockServiceState.merchantInserts[0]?.price_verification_status).toBe('unverified');
      expect(mockServiceState.merchantInserts[0]?.price_verified_at).toBeNull();
      // The listing insert already carries the proven source, the
      // validated listing URL and the token's check time as the
      // observation time (the gate reads last_synced_at, never
      // updated_at).
      expect(mockServiceState.merchantInserts[0]?.price_source).toBe('ebay-browse-api');
      expect(mockServiceState.merchantInserts[0]?.url).toBe('https://www.ebay.com/itm/123456789');
      expect(mockServiceState.merchantInserts[0]?.last_synced_at).toBe(fetchedAt);

      // The gate — and only the gate — stamps 'verified' on BOTH
      // rows at the token's check time, then the publish flip
      // runs. Exactly these three updates, in this order.
      expect(mockServiceState.updateCalls).toEqual([
        {
          table: 'products',
          patch: { price_verification_status: 'verified', price_verified_at: fetchedAt },
          filters: [{ column: 'id', value: 'p-1' }],
        },
        {
          table: 'merchant_products',
          patch: { price_verification_status: 'verified', price_verified_at: fetchedAt },
          filters: [
            { column: 'product_id', value: 'p-1' },
            { column: 'merchant_id', value: 'm-ebay' },
          ],
        },
        {
          table: 'products',
          patch: { status: 'published' },
          filters: [{ column: 'id', value: 'p-1' }],
        },
      ]);
    } finally {
      delete process.env[PREVIEW_SIGNING_SECRET_ENV];
    }
  });

  it('eBay source without a carried preview time stays unverified (C1)', async () => {
    // Phase 4 (security, C1): this used to stamp 'verified' with
    // price_verified_at NULL — a dateless verified claim. No
    // check date, no verified stamp.
    const { body } = await postApprove('ebay-browse-api');
    expect((body.data as Record<string, unknown>).inserted).toEqual(['macbook-air-13']);
    expect(mockServiceState.productInserts[0]?.price_verification_status).toBe('unverified');
    expect(mockServiceState.productInserts[0]?.price_verified_at).toBeNull();
    expect(mockServiceState.merchantInserts[0]?.price_verification_status).toBe('unverified');
    expect(mockServiceState.merchantInserts[0]?.price_verified_at).toBeNull();
  });

  it('eBay source with a 30-day-old preview time stays unverified (C1)', async () => {
    const stale = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { body } = await postApprove('ebay-browse-api', stale);
    expect((body.data as Record<string, unknown>).inserted).toEqual(['macbook-air-13']);
    expect(mockServiceState.productInserts[0]?.price_verification_status).toBe('unverified');
    expect(mockServiceState.productInserts[0]?.price_verified_at).toBeNull();
  });

  it('eBay source with a future preview time stays unverified (C1)', async () => {
    const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const { body } = await postApprove('ebay-browse-api', future);
    expect((body.data as Record<string, unknown>).inserted).toEqual(['macbook-air-13']);
    expect(mockServiceState.productInserts[0]?.price_verification_status).toBe('unverified');
    expect(mockServiceState.productInserts[0]?.price_verified_at).toBeNull();
  });

  it('a failed merchant-listing insert deletes the just-inserted product row (M4)', async () => {
    // Phase 4 (security, M4): the old code left the orphan
    // product public in legacy mode with no price and no
    // listing. The approve now mirrors the publish-failure
    // cleanup and removes the row, so a re-approve can retry.
    mockServiceState.failMerchantInsert = true;
    const { res, body } = await postApprove();
    expect(res.status).toBe(200);
    const data = body.data as Record<string, unknown>;
    expect(data.inserted).toEqual([]);
    const skipped = data.skipped as Array<{ row: number; reason: string }>;
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.reason).toContain('Merchant listing failed');
    expect(mockServiceState.deletes).toContainEqual({ table: 'products' });
    expect(mockServiceState.updates).toHaveLength(0);
  });

  it('a failed audit-log insert surfaces auditLogged:false but still approves (M6)', async () => {
    // Phase 4 (security, M6): audit loss used to be invisible
    // (logger.warn only). The batch still succeeds — the audit
    // must never fail an approve — but the response says so.
    mockServiceState.failAuditInsert = true;
    const { res, body } = await postApprove();
    expect(res.status).toBe(200);
    const data = body.data as Record<string, unknown>;
    expect(data.inserted).toEqual(['macbook-air-13']);
    expect(data.auditLogged).toBe(false);
  });

  it('a successful approve surfaces auditLogged:true (M6)', async () => {
    const { body } = await postApprove();
    expect((body.data as Record<string, unknown>).auditLogged).toBe(true);
  });

  it('a twin appearing after the insert is flagged in skipped, row NOT auto-deleted (M8)', async () => {
    // Phase 4 (security, M8): the pre-insert guard cannot see a
    // twin inserted by a concurrent approve mid-batch. The
    // post-insert re-guard flags it — the row stays PENDING (never
    // published) for manual review, and is NOT auto-deleted.
    mockServiceState.raceTwin = { id: 'p-race', slug: 'macbook-air-13', gtin: null };
    const { res, body } = await postApprove();
    expect(res.status).toBe(200);
    const data = body.data as Record<string, unknown>;
    expect(data.inserted).toEqual([]);
    const skipped = data.skipped as Array<{ row: number; reason: string }>;
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.reason).toContain('Identity race');
    expect(skipped[0]?.reason).toContain('matched by slug');
    // Flagged, not deleted: the row stays pending for the admin
    // to resolve which row is canonical.
    expect(mockServiceState.deletes).toHaveLength(0);
    expect(mockServiceState.updates).toHaveLength(0);
  });

  it('two rows sharing one GTIN in a single approve call: exactly one inserts, the second is held (G)', async () => {
    // Phase 4 (test quality, G): reviewIntakeRows validates
    // against a pre-loaded snapshot, so two rows in the SAME batch
    // with the same GTIN both pass review — the second is a
    // near-duplicate, and planIntakeInsert EXCLUDES near-duplicates
    // unless the admin explicitly includes the row. The live guard
    // is the backstop for exactly that override: the admin
    // includes row 3, the first row already inserted with the
    // GTIN, and the guard must hold row 3 in skipped. Before the
    // fake upgrade the guard saw [] (the fake's products select
    // never returned inserted rows) and BOTH rows inserted.
    const { res, body } = await postApprove(undefined, undefined, {
      action: 'approve',
      rows: [
        {
          rowNumber: 2,
          name: 'Twin Laptop',
          slug: 'twin-laptop',
          brand: 'Acme',
          category: 'Laptops',
          price: '999',
          currency: 'USD',
          merchant: 'amazon',
          gtin: '4006381333931',
        },
        {
          rowNumber: 3,
          name: 'Twin Laptop Pro',
          slug: 'twin-laptop-pro',
          brand: 'Acme',
          category: 'Laptops',
          price: '1099',
          currency: 'USD',
          merchant: 'amazon',
          gtin: '4006381333931',
        },
      ],
      // The admin explicitly includes the near-duplicate row —
      // the guard, not the review, is what must hold it.
      includeRowNumbers: [3],
    });
    expect(res.status).toBe(200);
    const data = body.data as Record<string, unknown>;
    expect(data.inserted).toEqual(['twin-laptop']);
    const skipped = data.skipped as Array<{ row: number; reason: string }>;
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.row).toBe(3);
    expect(skipped[0]?.reason).toContain('Duplicate of existing product');
    expect(skipped[0]?.reason).toContain('matched by gtin');
    expect(mockServiceState.productInserts).toHaveLength(1);
    expect(mockServiceState.productInserts[0]?.slug).toBe('twin-laptop');
    expect(mockServiceState.merchantInserts).toHaveLength(1);
  });

  it('retries without the 045 columns on 42703 and reports legacy mode', async () => {
    mockServiceState.failNewColumns = true;
    const { res, body } = await postApprove();
    expect(res.status).toBe(200);
    expect((body.data as Record<string, unknown>).inserted).toEqual(['macbook-air-13']);
    expect((body.data as Record<string, unknown>).publication).toBe('legacy-no-status-column');
    // Phase 4 (test quality, G): a failed insert records
    // NOTHING — the with-columns attempt never created a row, so
    // only the successful legacy insert is recorded (the old fake
    // recorded the failed attempt too, and the old expectation
    // pinned that: productInserts 2, merchantInserts 2).
    expect(mockServiceState.productInserts).toHaveLength(1);
    expect(mockServiceState.productInserts[0]).not.toHaveProperty('status');
    expect(mockServiceState.merchantInserts).toHaveLength(1);
    // No publish flip in legacy mode (no status column to flip).
    expect(mockServiceState.updates).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Item 17 — pipeline wiring decision + wrapper
// ---------------------------------------------------------------------------

const mockRegistry = vi.hoisted(() => ({
  available: [] as Array<{ key: string }>,
  // Sections 21–25, Stage B (B2) — refreshPricesViaPipeline reads
  // getAll() for the unavailable-reason string, so the mock
  // registry must provide it (was missing → getAll is not a
  // function when no provider is available).
  all: [] as Array<{ name: string; getNotConfiguredReason: () => string | null }>,
}));
const mockProcessor = vi.hoisted(() => ({
  fn: vi.fn(),
}));

vi.mock('@/services/providers', () => ({
  getProviderRegistry: () => ({
    getAvailable: () => mockRegistry.available,
    getAll: () => mockRegistry.all,
  }),
}));

vi.mock('@/lib/workers/processors', () => ({
  processors: {
    'price.refresh': (...args: unknown[]) => mockProcessor.fn(...args),
  },
}));

function fakeDueClient(rows: Array<{ id: string }>) {
  const chain: Record<string, unknown> = {};
  chain.select = () => chain;
  chain.is = () => chain;
  chain.lte = () => chain;
  chain.order = () => chain;
  chain.limit = () => chain;
  chain.eq = () => chain;
  chain.then = (resolve: (v: unknown) => void) => {
    resolve({ data: rows, error: null });
  };
  return { from: () => chain } as unknown as AnySupabaseClient;
}

describe('pipeline refresh wrapper (item 17)', () => {
  beforeEach(() => {
    mockRegistry.available = [];
    mockProcessor.fn.mockReset();
  });

  it('reports the wiring decision in code: ingestion is NOT the refresh path', () => {
    const src = readRepo('services/pipeline-refresh.ts');
    expect(src).toContain('do NOT wire the refresh chain to pipeline');
    expect(src).toContain('ingestProduct');
    expect(src).toContain("processors['price.refresh']");
    expect(src).toContain('refreshPricesViaPipeline');
    // The exact call site for the later worker, documented in the file.
    expect(src).toContain('app/api/v1/prices/refresh/route.ts');
    expect(src).toContain("runRefreshStep(\n *     'refreshPricesViaPipeline'");
  });

  it('Stage D wired the refresh route (this assertion superseded the pre-wiring check)', () => {
    const route = readRepo('app/api/v1/prices/refresh/route.ts');
    expect(route).toContain('refreshPricesViaPipeline');
    expect(route).toContain('pipeline-refresh');
    expect(route).toContain('pipeline: summarizeStep(pipeline, {');
    // Ingestion is still NOT wired — the step re-fetches prices,
    // it never creates products.
    expect(route).not.toContain('ingestBatch');
    expect(route).not.toContain('ingestProduct');
  });

  it('skips honestly with no available provider and never calls the processor', async () => {
    const { refreshPricesViaPipeline } = await import('@/services/pipeline-refresh');
    const result = await refreshPricesViaPipeline(fakeDueClient([{ id: 'p-1' }]));
    expect(result.available).toBe(false);
    expect(result.reason).toBe('no-available-provider');
    expect(result.checked).toBe(0);
    expect(mockProcessor.fn).not.toHaveBeenCalled();
  });

  it('runs the price.refresh processor once per due product and aggregates', async () => {
    mockRegistry.available = [{ key: 'apify' }];
    mockProcessor.fn
      .mockResolvedValueOnce({ success: true, processed: 1 })
      .mockResolvedValueOnce({ success: false, processed: 0, errors: ['No product sources found for product'] });
    const { refreshPricesViaPipeline } = await import('@/services/pipeline-refresh');
    const result = await refreshPricesViaPipeline(
      fakeDueClient([{ id: 'p-1' }, { id: 'p-2' }])
    );
    expect(result.available).toBe(true);
    expect(result.checked).toBe(2);
    expect(result.refreshed).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('p-2');
    expect(mockProcessor.fn).toHaveBeenCalledTimes(2);
    expect(mockProcessor.fn).toHaveBeenCalledWith({
      type: 'price.refresh',
      data: { productId: 'p-1' },
    });
  });

  it('returns checked 0 with no due products', async () => {
    mockRegistry.available = [{ key: 'apify' }];
    const { refreshPricesViaPipeline } = await import('@/services/pipeline-refresh');
    const result = await refreshPricesViaPipeline(fakeDueClient([]));
    expect(result).toEqual({
      available: true,
      checked: 0,
      refreshed: 0,
      failed: 0,
      errors: [],
      verificationFailures: 0,
      verificationErrors: [],
    });
    expect(mockProcessor.fn).not.toHaveBeenCalled();
  });

  // Cycle 3 (M-66) — a failed verification stamp is surfaced on
  // the run result instead of being swallowed: the re-fetch stays
  // a success, but the product is never reported as verified
  // when the stamp did not land.
  it('surfaces a refused verification stamp without failing the re-fetch', async () => {
    mockRegistry.available = [{ key: 'apify' }];
    mockProcessor.fn.mockResolvedValue({
      success: true,
      processed: 1,
      fetchedAt: new Date().toISOString(),
    });
    const { refreshPricesViaPipeline } = await import('@/services/pipeline-refresh');
    const result = await refreshPricesViaPipeline(fakeDueClient([{ id: 'p-1' }]));
    expect(result.available).toBe(true);
    expect(result.checked).toBe(1);
    expect(result.refreshed).toBe(1);
    expect(result.failed).toBe(0);
    // fakeDueClient returns bare { id } rows for every table, so
    // the gate has no identity, no listing source, no price — it
    // refuses the stamp, and the refusal must be visible.
    expect(result.verificationFailures).toBe(1);
    expect(result.verificationErrors).toHaveLength(1);
    expect(result.verificationErrors[0]).toContain('p-1');
  });

  it('counts no verification failure when the stamp lands', async () => {
    mockRegistry.available = [{ key: 'apify' }];
    const nowIso = new Date().toISOString();
    // Table-aware fake: the gate reads products, merchant_products,
    // merchants and currencies, so each select must return its own
    // rows (fakeDueClient returns the due rows for every table).
    type Row = Record<string, unknown>;
    const tables: Record<string, Row[]> = {
      products: [
        {
          id: 'p-1',
          name: 'MacBook Air 13',
          brand: 'Apple',
          slug: 'macbook-air-13',
          status: 'published',
          deleted_at: null,
          next_refresh_at: '2026-11-01T00:00:00.000Z',
        },
      ],
      merchant_products: [
        {
          product_id: 'p-1',
          merchant_id: 'm-ebay',
          merchant_sku: 'v1|ebay-1|0',
          price: 899,
          currency_id: 'cur-usd',
          url: 'https://www.ebay.com/itm/ebay-1',
          updated_at: nowIso,
          last_synced_at: nowIso,
          price_source: 'merchant-feed',
          deleted_at: null,
        },
      ],
      merchants: [{ id: 'm-ebay', slug: 'ebay' }],
      currencies: [{ id: 'cur-usd', code: 'USD' }],
    };
    const client = {
      tables,
      from(table: string) {
        const rows = tables[table] ?? [];
        const chain: Record<string, unknown> = {};
        let patch: Row | null = null;
        const filters: Array<(r: Row) => boolean> = [];
        chain.select = () => chain;
        chain.eq = (field: string, value: unknown) => {
          filters.push((r) => r[field] === value);
          return chain;
        };
        chain.is = (field: string, value: unknown) => {
          filters.push((r) => r[field] === value);
          return chain;
        };
        chain.lte = (field: string, value: unknown) => {
          filters.push(
            (r) => typeof r[field] === 'string' && (r[field] as string) <= (value as string)
          );
          return chain;
        };
        chain.order = () => chain;
        chain.limit = () => chain;
        chain.update = (p: Row) => {
          patch = p;
          return chain;
        };
        chain.then = (resolve: (v: unknown) => void) => {
          const matched = rows.filter((r) => filters.every((f) => f(r)));
          if (patch) for (const r of matched) Object.assign(r, patch);
          resolve({ data: matched, error: null });
        };
        return chain;
      },
    };
    mockProcessor.fn.mockResolvedValue({
      success: true,
      processed: 1,
      fetchedAt: nowIso,
    });
    const { refreshPricesViaPipeline } = await import('@/services/pipeline-refresh');
    const result = await refreshPricesViaPipeline(
      client as unknown as AnySupabaseClient
    );
    expect(result).toMatchObject({
      available: true,
      checked: 1,
      refreshed: 1,
      failed: 0,
      verificationFailures: 0,
    });
    expect(result.verificationErrors).toEqual([]);
    expect(tables.products[0].price_verification_status).toBe('verified');
  });
});

// ---------------------------------------------------------------------------
// Item 18 — dedicated saved-searches page
// ---------------------------------------------------------------------------

describe('saved-searches dedicated page (item 18)', () => {
  it('exists with metadata, renders the shared component, and links from the dashboard', () => {
    const page = readRepo('app/dashboard/saved-searches/page.tsx');
    expect(page).toContain('export const metadata');
    expect(page).toContain("title: 'Saved searches'");
    expect(page).toContain('<SavedSearches />');
    expect(page).toContain('/search');
    expect(page).toContain('Save search');

    expect(existsSync(join(process.cwd(), 'app/dashboard/saved-searches/loading.tsx'))).toBe(true);

    const dashboard = readRepo('app/dashboard/page.tsx');
    expect(dashboard).toContain('/dashboard/saved-searches');
  });

  it('is auth-gated by the dashboard layout and NOT in the sitemap (robots-disallowed)', () => {
    const layout = readRepo('app/dashboard/layout.tsx');
    expect(layout).toContain('index: false');
    const sitemap = readRepo('app/sitemap.ts');
    expect(sitemap).not.toContain('/dashboard/saved-searches');
  });
});
