/**
 * Phase 4 (perf) — retailer lookups in `price.refresh` are memoised
 * per job. Many sources share one retailer; the lookup used to run
 * once per source (N+1). These tests pin the memo: two sources on
 * the same retailer cost ONE retailers query, two on different
 * retailers cost two, and a missing retailer is also looked up
 * only once (both sources then report "Retailer not found").
 *
 * Harness shape mirrors tests/phase3-bestbuy-terms.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

type FakeRow = Record<string, unknown>;

const pstate = vi.hoisted(() => ({
  sources: [] as FakeRow[],
  historyRows: [] as FakeRow[],
  inserts: [] as FakeRow[],
  sourceUpdates: [] as FakeRow[],
  currencies: [{ id: 'cur-usd', code: 'USD' }] as FakeRow[],
  fetchPayload: null as unknown,
  fetchCalls: 0,
  // Phase 4 (security, L1): artificial provider latency, so a
  // test can tell fetch-start time apart from loop-end time.
  fetchDelayMs: 0,
  retailerSlug: 'bestbuy',
  retailerLookups: 0,
  retailerRows: new Map<string, FakeRow>(),
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      let patch: FakeRow = {};
      chain.select = () => chain;
      chain.eq = () => chain;
      chain.is = () => chain;
      chain.order = () => chain;
      chain.limit = () => chain;
      chain.update = (p: FakeRow) => {
        patch = p;
        return chain;
      };
      chain.insert = async (row: FakeRow) => {
        if (table === 'price_history') pstate.inserts.push(row);
        return { data: [{ id: 'new-row', ...row }], error: null };
      };
      chain.maybeSingle = async () => {
        if (table === 'retailers') {
          pstate.retailerLookups += 1;
          // The lookup filters by id in production; this fake
          // returns the row the test seeded for the queried id
          // via the last eq value — simplified: the test seeds
          // exactly one retailer row per id through retailerRows
          // and the processor's memo means the second source
          // never reaches this call, so returning the single
          // seeded row is faithful for the memo assertion.
          const rows = [...pstate.retailerRows.values()];
          return { data: rows[0] ?? null, error: null };
        }
        return { data: null, error: null };
      };
      chain.then = (
        onFulfilled: (v: { data: FakeRow[] | null; error: unknown }) => unknown,
        onRejected?: (e: unknown) => unknown
      ) => {
        if (Object.keys(patch).length > 0) {
          pstate.sourceUpdates.push({ table, ...patch });
          return Promise.resolve({ data: [], error: null }).then(
            onFulfilled as never,
            onRejected as never
          );
        }
        const data =
          table === 'product_sources'
            ? pstate.sources
            : table === 'currencies'
              ? pstate.currencies
              : pstate.historyRows;
        return Promise.resolve({ data, error: null }).then(
          onFulfilled as never,
          onRejected as never
        );
      };
      return chain;
    },
  }),
}));

vi.mock('@/services/providers', () => ({
  getProviderRegistry: () => ({
    get: (key: string) => (key === 'bestbuy' || key === 'csv' ? { key } : undefined),
  }),
  callProviderFetch: async () => {
    pstate.fetchCalls += 1;
    if (pstate.fetchDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pstate.fetchDelayMs));
    }
    return pstate.fetchPayload;
  },
  callProviderSearch: vi.fn(async () => []),
}));

vi.mock('@/services/visual-search', () => ({
  captionPublicImageUrl: vi.fn(async () => null),
  embedText: vi.fn(async () => null),
  embedTextClip: vi.fn(async () => null),
  searchVisualByImageUrl: vi.fn(async () => []),
}));

vi.mock('@/services/ai-engine/health-report', () => ({
  reportAiProviderHealth: vi.fn(async () => undefined),
  reportProviderSyncHistory: vi.fn(async () => undefined),
}));

vi.mock('@/services/data-sources', () => ({
  recordDataSourceSync: vi.fn(async () => undefined),
}));

vi.mock('@/lib/cache/ai-invalidation', () => ({
  invalidateAiForProduct: vi.fn(async () => undefined),
}));

vi.mock('@/services/provider-rate-limits', () => ({
  acquireProviderFetchSlot: vi.fn(async () => ({ waitedMs: 0 })),
}));

vi.mock('@/services/last-successful-update', () => ({
  markProductSuccessfullyUpdated: vi.fn(async () => ({ persisted: true })),
}));

import { processors } from '@/lib/workers/processors';

// B1 (Repair Agent B): the mocked Supabase client is built with the
// service-role key — ingestion/processors fail loud without one, so
// these tests set a placeholder key. The key is never used against a
// real database (createClient is mocked in each file).
// Serial-run isolation (auth audit B1): this placeholder must not
// leak to later files in the single-fork run — restore the previous
// value (usually unset) when this file finishes.
const prevServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test-service-role-key';
afterAll(() => {
  if (prevServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceRoleKey;
});

const PAYLOAD = (externalId: string) => ({
  externalId,
  retailerSlug: 'bestbuy',
  name: 'MacBook Air 13',
  price: 999,
  currency: 'USD',
  url: `https://www.bestbuy.com/site/apple-macbook-air-13/${externalId}.p?skuId=${externalId}`,
  availability: 'in_stock' as const,
});

function resetState(
  sources: FakeRow[],
  retailerRows: Array<[string, FakeRow]>
) {
  pstate.sources = sources;
  pstate.historyRows = [];
  pstate.inserts = [];
  pstate.sourceUpdates = [];
  pstate.fetchCalls = 0;
  pstate.fetchDelayMs = 0;
  pstate.retailerLookups = 0;
  pstate.retailerRows = new Map(retailerRows);
  pstate.fetchPayload = PAYLOAD('1234567');
}

function twoSources(sameRetailer: boolean): FakeRow[] {
  return [
    {
      id: 'src-1',
      product_id: 'p-1',
      retailer_id: 'r-bestbuy',
      external_id: '1234567',
      provider_key: 'bestbuy',
      last_fetched_at: null,
    },
    {
      id: 'src-2',
      product_id: 'p-1',
      retailer_id: sameRetailer ? 'r-bestbuy' : 'r-other',
      external_id: '7654321',
      provider_key: 'bestbuy',
      last_fetched_at: null,
    },
  ];
}

describe('Phase 4 — price.refresh retailer lookup memoisation', () => {
  beforeEach(() => {
    pstate.retailerSlug = 'bestbuy';
  });

  it('two sources on the same retailer cost ONE retailers query', async () => {
    resetState(twoSources(true), [
      ['r-bestbuy', { id: 'r-bestbuy', slug: 'bestbuy', country: 'US' }],
    ]);
    const result = await processors['price.refresh']({
      type: 'price.refresh',
      data: { productId: 'p-1' },
    });
    expect(result.success).toBe(true);
    expect(result.processed).toBe(2);
    expect(pstate.fetchCalls).toBe(2);
    expect(pstate.retailerLookups).toBe(1);
  });

  it('two sources on different retailers cost TWO retailers queries', async () => {
    resetState(twoSources(false), [
      ['r-bestbuy', { id: 'r-bestbuy', slug: 'bestbuy', country: 'US' }],
      ['r-other', { id: 'r-other', slug: 'bestbuy', country: 'US' }],
    ]);
    const result = await processors['price.refresh']({
      type: 'price.refresh',
      data: { productId: 'p-1' },
    });
    expect(result.success).toBe(true);
    expect(result.processed).toBe(2);
    expect(pstate.retailerLookups).toBe(2);
  });

  it('a missing retailer is looked up once and both sources fail safely', async () => {
    resetState(twoSources(true), []);
    const result = await processors['price.refresh']({
      type: 'price.refresh',
      data: { productId: 'p-1' },
    });
    expect(pstate.retailerLookups).toBe(1);
    expect(pstate.fetchCalls).toBe(0);
    expect(result.processed).toBe(0);
    expect(result.errors).toHaveLength(2);
    expect(result.errors?.[0]).toContain('Retailer not found');
  });

  it('last_fetched_at is the fetch start, not the loop end (L1)', async () => {
    // Phase 4 (security, L1): with a slow fetch, stamping the
    // loop-end time would inflate how fresh the fetch looks — the
    // 72h Best Buy cache window reads this column. The update
    // patch must equal the price-history point's observed_at
    // (both are the fetch-start time).
    resetState(twoSources(true).slice(0, 1), [
      ['r-bestbuy', { id: 'r-bestbuy', slug: 'bestbuy', country: 'US' }],
    ]);
    pstate.fetchDelayMs = 150;
    const result = await processors['price.refresh']({
      type: 'price.refresh',
      data: { productId: 'p-1' },
    });
    expect(result.success).toBe(true);
    expect(result.processed).toBe(1);
    const sourcePatch = pstate.sourceUpdates.find(
      (row) => row.table === 'product_sources' && typeof row.last_fetched_at === 'string'
    );
    expect(sourcePatch).toBeDefined();
    const historyPoint = pstate.inserts.find(
      (row) => typeof row.observed_at === 'string'
    );
    expect(historyPoint).toBeDefined();
    expect(sourcePatch?.last_fetched_at).toBe(historyPoint?.observed_at);
    // And it is genuinely the fetch START: at least the fetch
    // delay earlier than when the run finished.
    expect(
      Date.now() - Date.parse(sourcePatch?.last_fetched_at as string)
    ).toBeGreaterThanOrEqual(100);
  });
});
