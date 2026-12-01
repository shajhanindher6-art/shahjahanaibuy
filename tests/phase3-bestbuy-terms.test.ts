/**
 * Phase 3 — Best Buy terms wiring tests.
 *
 * Two enforcements, both pure-decision tested plus a
 * processor-level test for the refresh side:
 *  - refresh: a Best Buy source fetched within 72h is served from
 *    cache (no API call); older or unknown fetch times re-fetch.
 *  - display: a Best Buy link older than 7 days is not shown
 *    (url nulled, row kept); other merchants are unaffected.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import {
  BESTBUY_CACHE_TTL_MS,
  BESTBUY_LINK_TTL_MS,
  expireBestBuyLinks,
  isBestBuyCacheExpired,
  isBestBuyLinkExpired,
  isMerchantLinkExpired,
  shouldSkipBestBuyFetch,
} from '@/lib/bestbuy-terms';

const NOW = new Date('2026-11-22T15:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('Phase 3 — Best Buy terms helpers', () => {
  it('cache: fresh within 72h, expired after', () => {
    expect(isBestBuyCacheExpired(new Date(NOW.getTime() - 71 * HOUR), NOW)).toBe(false);
    expect(isBestBuyCacheExpired(new Date(NOW.getTime() - 73 * HOUR), NOW)).toBe(true);
    expect(isBestBuyCacheExpired(null, NOW)).toBe(true);
    expect(isBestBuyCacheExpired('not-a-date', NOW)).toBe(true);
    expect(BESTBUY_CACHE_TTL_MS).toBe(72 * HOUR);
  });

  it('link: fresh within 7 days, expired after', () => {
    expect(isBestBuyLinkExpired(new Date(NOW.getTime() - 6 * DAY), NOW)).toBe(false);
    expect(isBestBuyLinkExpired(new Date(NOW.getTime() - 8 * DAY), NOW)).toBe(true);
    expect(isBestBuyLinkExpired(null, NOW)).toBe(true);
    expect(BESTBUY_LINK_TTL_MS).toBe(7 * DAY);
  });

  it('shouldSkipBestBuyFetch: only Best Buy, only when fresh', () => {
    expect(shouldSkipBestBuyFetch('bestbuy', new Date(NOW.getTime() - HOUR), NOW)).toBe(true);
    expect(shouldSkipBestBuyFetch('best-buy', new Date(NOW.getTime() - HOUR), NOW)).toBe(true);
    expect(shouldSkipBestBuyFetch('bestbuy', new Date(NOW.getTime() - 4 * DAY), NOW)).toBe(false);
    expect(shouldSkipBestBuyFetch('bestbuy', null, NOW)).toBe(false);
    expect(shouldSkipBestBuyFetch('ebay', new Date(NOW.getTime() - HOUR), NOW)).toBe(false);
    expect(shouldSkipBestBuyFetch('walmart', new Date(NOW.getTime() - HOUR), NOW)).toBe(false);
    expect(shouldSkipBestBuyFetch(null, new Date(NOW.getTime() - HOUR), NOW)).toBe(false);
  });

  it('isMerchantLinkExpired: only Best Buy links expire', () => {
    expect(isMerchantLinkExpired('bestbuy', new Date(NOW.getTime() - 8 * DAY), NOW)).toBe(true);
    expect(isMerchantLinkExpired('bestbuy', new Date(NOW.getTime() - DAY), NOW)).toBe(false);
    expect(isMerchantLinkExpired('bestbuy', null, NOW)).toBe(true);
    expect(isMerchantLinkExpired('ebay', new Date(NOW.getTime() - 30 * DAY), NOW)).toBe(false);
    expect(isMerchantLinkExpired('ebay', null, NOW)).toBe(false);
    expect(isMerchantLinkExpired(null, new Date(NOW.getTime() - 30 * DAY), NOW)).toBe(false);
  });

  it('expireBestBuyLinks: nulls only expired Best Buy urls, keeps the rows', () => {
    const slugs = new Map([
      ['m-bb', 'bestbuy'],
      ['m-ebay', 'ebay'],
    ]);
    const listings = [
      {
        merchantId: 'm-bb',
        url: 'https://www.bestbuy.com/site/x/1.p?skuId=1',
        lastSyncedAt: new Date(NOW.getTime() - 8 * DAY).toISOString(),
      },
      {
        merchantId: 'm-bb',
        url: 'https://www.bestbuy.com/site/x/2.p?skuId=2',
        lastSyncedAt: new Date(NOW.getTime() - DAY).toISOString(),
      },
      {
        merchantId: 'm-ebay',
        url: 'https://www.ebay.com/itm/123',
        lastSyncedAt: new Date(NOW.getTime() - 30 * DAY).toISOString(),
      },
      {
        merchantId: 'm-bb',
        url: 'https://www.bestbuy.com/site/x/3.p?skuId=3',
        lastSyncedAt: null,
      },
    ];
    const out = expireBestBuyLinks(listings, slugs, NOW);
    expect(out[0].url).toBeNull();
    expect(out[1].url).toBe('https://www.bestbuy.com/site/x/2.p?skuId=2');
    expect(out[2].url).toBe('https://www.ebay.com/itm/123');
    expect(out[3].url).toBeNull();
    // The rows stay — price and "Last checked" are untouched.
    expect(out).toHaveLength(4);
    expect(out[0].lastSyncedAt).toBe(listings[0].lastSyncedAt);
  });
});

// ---------------------------------------------------------------------------
// Processor-level cache tests — same harness shape as
// final100-verification-spine-invalid-response.test.ts.
// ---------------------------------------------------------------------------

type FakeRow = Record<string, unknown>;

const pstate = vi.hoisted(() => ({
  sources: [] as FakeRow[],
  historyRows: [] as FakeRow[],
  inserts: [] as FakeRow[],
  sourceUpdates: [] as FakeRow[],
  currencies: [{ id: 'cur-usd', code: 'USD' }] as FakeRow[],
  fetchPayload: null as unknown,
  fetchCalls: 0,
  retailerSlug: 'bestbuy',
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
        if (table === 'retailers') return { data: { slug: pstate.retailerSlug }, error: null };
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

const BESTBUY_PAYLOAD = {
  externalId: '1234567',
  retailerSlug: 'bestbuy',
  name: 'MacBook Air 13',
  price: 999,
  currency: 'USD',
  url: 'https://www.bestbuy.com/site/apple-macbook-air-13/1234567.p?skuId=1234567',
  availability: 'in_stock' as const,
};

function resetProcessorState(lastFetchedAt: string | null, retailerSlug = 'bestbuy') {
  pstate.sources = [
    {
      id: 'src-1',
      product_id: 'p-1',
      retailer_id: 'r-bestbuy',
      external_id: '1234567',
      provider_key: 'bestbuy',
      last_fetched_at: lastFetchedAt,
    },
  ];
  pstate.historyRows = [];
  pstate.inserts = [];
  pstate.sourceUpdates = [];
  pstate.fetchPayload = BESTBUY_PAYLOAD;
  pstate.fetchCalls = 0;
  pstate.retailerSlug = retailerSlug;
}

describe('Phase 3 — Best Buy 72h cache in price.refresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-22T15:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a Best Buy source fetched 1h ago is served from cache: no API call', async () => {
    const fetchedAt = new Date(Date.now() - HOUR).toISOString();
    resetProcessorState(fetchedAt);
    const result = await processors['price.refresh']({
      type: 'price.refresh',
      data: { productId: 'p-1' },
    });
    expect(pstate.fetchCalls).toBe(0);
    expect(result.success).toBe(true);
    expect(result.processed).toBe(1);
    // The observation time is the ORIGINAL fetch, never "now".
    expect(result.fetchedAt).toBe(fetchedAt);
    expect((result.metadata as Record<string, unknown>)?.cacheHits).toBe(1);
    expect(pstate.inserts).toHaveLength(0);
    // last_fetched_at is not rewritten on a cache-hit.
    expect(
      pstate.sourceUpdates.some((u) => u.table === 'product_sources' && 'last_fetched_at' in u)
    ).toBe(false);
  });

  it('a Best Buy source fetched 4 days ago re-fetches from the API', async () => {
    resetProcessorState(new Date(Date.now() - 4 * DAY).toISOString());
    const result = await processors['price.refresh']({
      type: 'price.refresh',
      data: { productId: 'p-1' },
    });
    expect(pstate.fetchCalls).toBe(1);
    expect(result.success).toBe(true);
    expect(result.processed).toBe(1);
    expect((result.metadata as Record<string, unknown>)?.cacheHits).toBe(0);
    expect(pstate.inserts).toHaveLength(1);
  });

  it('a Best Buy source never fetched re-fetches (unknown age = expired)', async () => {
    resetProcessorState(null);
    const result = await processors['price.refresh']({
      type: 'price.refresh',
      data: { productId: 'p-1' },
    });
    expect(pstate.fetchCalls).toBe(1);
    expect(result.success).toBe(true);
  });

  it('a non-Best Buy source with a fresh fetch still re-fetches', async () => {
    resetProcessorState(new Date(Date.now() - HOUR).toISOString(), 'amazon');
    // The amazon source resolves through the csv provider key in
    // this harness (registry returns a provider for 'csv').
    pstate.sources[0].provider_key = 'csv';
    const result = await processors['price.refresh']({
      type: 'price.refresh',
      data: { productId: 'p-1' },
    });
    expect(pstate.fetchCalls).toBe(1);
    expect(result.success).toBe(true);
    expect((result.metadata as Record<string, unknown>)?.cacheHits).toBe(0);
  });
});
