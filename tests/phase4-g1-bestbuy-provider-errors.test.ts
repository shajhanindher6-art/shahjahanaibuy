/**
 * Phase 4 (G1) — Best Buy provider error handling, DELTA coverage.
 *
 * `tests/bestbuy-provider.test.ts` already pins: no-key behaviour,
 * full-product mapping, invalid UPC, MAP fallback, fetch 404 / inactive,
 * search skip of no-price rows, UPC/model search, 403 → RateLimited,
 * 500 → FetchError, malformed JSON, no-products-list. This file pins
 * ONLY what it does not:
 * - HTTP 429 → ProviderRateLimitedError (Phase 4 fix: it used to fall
 *   through to ProviderFetchError, which the call guard treats as
 *   transient and retries 3x — retrying a limit burns more calls).
 * - 403 costs exactly one fetch call (no retry at the client).
 * - Oversize body (>5 MB) → ProviderFetchError.
 * - Search 404 → ProviderFetchError (fetch 404 is null, search 404 is
 *   an error — the two ops differ by design).
 * - Fetch with a wrapped {products:[...]} body maps the first item.
 * - Non-numeric SKU / missing name rows are skipped in search.
 * - An off-host product URL is dropped but the row is kept.
 * - Currency is USD even though the response carries NO currency
 *   field (the assumption, pinned explicitly).
 * - Rows dropped by toRawProduct are counted + logged, so a
 *   systematically malformed feed is visible, not silent.
 *
 * Mocks return ONLY fields the real client reads (sku, name,
 * manufacturer, modelNumber, upc, salePrice, regularPrice,
 * priceUpdateDate, priceRestriction, onlineAvailability,
 * inStoreAvailability, orderable, description, shortDescription,
 * image, largeImage, mediumImage, thumbnailImage, url, details,
 * categoryPath, active) — never `currency`, `price`, `brand`,
 * `imageUrl`, `productUrl` or `itemId`. The key is a fake test
 * value, never a real credential; no test touches the network.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BestBuyProvider,
  resetBestBuyThrottleForTests,
} from '@/services/providers/bestbuy-provider';
import {
  ProviderFetchError,
  ProviderRateLimitedError,
} from '@/services/providers/errors';

const TEST_KEY = 'bb-test-key-000';

const PRODUCT = {
  sku: 6413523,
  name: 'Samsung Galaxy S24 Ultra 256GB (Unlocked) - Titanium Black',
  manufacturer: 'Samsung',
  modelNumber: 'SM-S928UZKAXAA',
  upc: '036000291452',
  salePrice: 1199.99,
  regularPrice: 1299.99,
  priceUpdateDate: '2026-11-13T10:00:00.000-05:00',
  onlineAvailability: true,
  inStoreAvailability: true,
  orderable: true,
  description: 'A flagship phone.',
  shortDescription: 'Flagship phone.',
  image: 'https://pisces.bbystatic.com/image2/BestBuy_US/images/products/6413/6413523_sd.jpg',
  largeImage: 'https://pisces.bbystatic.com/image2/BestBuy_US/images/products/6413/6413523ld.jpg',
  url: 'https://www.bestbuy.com/site/samsung-galaxy-s24-ultra/6413523.p?skuId=6413523',
  details: [{ name: 'Screen Size', value: '6.8 inches' }],
  categoryPath: [{ id: 'pcmcat123', name: 'Cell Phones' }],
  active: true,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Phase 4 (G1) — BestBuyProvider rate limits + error deltas', () => {
  beforeEach(() => {
    process.env.BESTBUY_API_KEY = TEST_KEY;
    resetBestBuyThrottleForTests();
  });

  afterEach(() => {
    delete process.env.BESTBUY_API_KEY;
  });

  it('HTTP 429 becomes ProviderRateLimitedError, not a retryable fetch error', async () => {
    const fetchMock = vi.fn(async () => new Response('too many requests', { status: 429 }));
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    await expect(provider.search({ query: 'laptop' })).rejects.toBeInstanceOf(
      ProviderRateLimitedError
    );
    await expect(
      provider.fetch({ externalId: '6413523', retailerSlug: 'bestbuy' })
    ).rejects.toThrow(/HTTP 429/);
    // Exactly one call each: the client never retries a limit.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('HTTP 403 costs exactly one fetch call', async () => {
    const fetchMock = vi.fn(async () => new Response('forbidden', { status: 403 }));
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    await expect(provider.search({ query: 'laptop' })).rejects.toBeInstanceOf(
      ProviderRateLimitedError
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('an oversize response body (>5 MB) becomes ProviderFetchError', async () => {
    const bigBody = 'x'.repeat(5_000_001);
    const fetchMock = vi.fn(async () => new Response(bigBody, { status: 200 }));
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    await expect(provider.search({ query: 'laptop' })).rejects.toBeInstanceOf(
      ProviderFetchError
    );
    await expect(provider.search({ query: 'laptop' })).rejects.toThrow(/too large/);
  });

  it('a search 404 is a fetch error — only a FETCH 404 is "not found"', async () => {
    const fetchMock = vi.fn(async () => new Response('not found', { status: 404 }));
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    await expect(provider.search({ query: 'laptop' })).rejects.toBeInstanceOf(
      ProviderFetchError
    );
    // ...while a fetch 404 stays null (already pinned in
    // bestbuy-provider.test.ts; re-asserted here for the contrast).
    expect(await provider.fetch({ externalId: '0000000', retailerSlug: 'bestbuy' })).toBeNull();
  });

  it('a fetch with a wrapped {products:[...]} body maps the first item', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ products: [PRODUCT] }));
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    const result = await provider.fetch({ externalId: '6413523', retailerSlug: 'bestbuy' });
    expect(result).not.toBeNull();
    expect(result!.externalId).toBe('6413523');
    expect(result!.price).toBe(1199.99);
  });

  it('search skips non-numeric SKUs and rows with no name', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        products: [
          PRODUCT,
          { ...PRODUCT, sku: 'ABC-123', name: 'Bad SKU Row' },
          { ...PRODUCT, sku: 9999999, name: '' },
          { ...PRODUCT, sku: 8888888, name: '   ' },
        ],
      })
    );
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    const results = await provider.search({ query: 'samsung' });
    expect(results).toHaveLength(1);
    expect(results[0]?.externalId).toBe('6413523');
  });

  it('an off-host product URL is dropped but the row is kept', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ ...PRODUCT, url: 'https://evil.example.com/p/6413523' })
    );
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    const result = await provider.fetch({ externalId: '6413523', retailerSlug: 'bestbuy' });
    expect(result).not.toBeNull();
    expect(result!.price).toBe(1199.99);
    expect(result!.url).toBeUndefined();
  });

  it('currency is USD even though the response carries no currency field', async () => {
    // The Best Buy API returns no currency field: the client
    // hardcodes USD (US API). Pinned explicitly so the assumption
    // is visible, never silent.
    const fetchMock = vi.fn(async () => jsonResponse(PRODUCT));
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    const result = await provider.fetch({ externalId: '6413523', retailerSlug: 'bestbuy' });
    expect(result!.currency).toBe('USD');
    expect('currency' in PRODUCT).toBe(false);
  });

  it('an all-unmappable search returns [] AND logs the dropped count', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fetchMock = vi.fn(async () =>
        jsonResponse({
          products: [
            { sku: 'ABC', name: 'No numeric SKU' },
            { sku: 111, name: '' },
            'not-an-object',
          ],
        })
      );
      const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
      const results = await provider.search({ query: 'samsung' });
      expect(results).toEqual([]);
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('dropped unmappable rows');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
