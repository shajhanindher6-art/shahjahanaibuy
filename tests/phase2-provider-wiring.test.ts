/**
 * Phase 2 — provider wiring for merchant URL + SKU validation
 * and the eBay observed-currency rule.
 *
 * Mocked fetch only, never a live key: all credentials below are
 * fake test values, and no test here touches the network.
 *
 * Covers:
 * - Best Buy: a non-numeric SKU row is skipped; an off-host or
 *   search-page URL is dropped from the product, never stored.
 * - Walmart: the same two rules on the Affiliate API mapper.
 * - eBay: a listing with no currency is skipped (never recorded
 *   as USD); an off-host item URL is dropped from the product.
 */
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BestBuyProvider,
  resetBestBuyThrottleForTests,
} from '@/services/providers/bestbuy-provider';
import {
  WalmartProvider,
  resetWalmartThrottleForTests,
} from '@/services/providers/walmart-provider';
import { EbayProvider } from '@/services/providers/ebay-provider';
import { resetEbayTokenCacheForTests } from '@/services/ebay-browse';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ---------------------------------------------------------------------------
// Best Buy
// ---------------------------------------------------------------------------

const BB_PRODUCT = {
  sku: 6413523,
  name: 'Samsung Galaxy S24 Ultra 256GB (Unlocked) - Titanium Black',
  manufacturer: 'Samsung',
  modelNumber: 'SM-S928UZKAXAA',
  upc: '036000291452',
  salePrice: 1199.99,
  regularPrice: 1299.99,
  onlineAvailability: true,
  orderable: true,
  url: 'https://www.bestbuy.com/site/samsung-galaxy-s24-ultra/6413523.p?skuId=6413523',
  active: true,
};

describe('Phase 2 — Best Buy mapper: SKU + URL validation', () => {
  beforeEach(() => {
    process.env.BESTBUY_API_KEY = 'bb-test-key-000';
    resetBestBuyThrottleForTests();
  });

  afterEach(() => {
    delete process.env.BESTBUY_API_KEY;
  });

  it('skips a row whose SKU is not numeric', async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      jsonResponse({ products: [{ ...BB_PRODUCT, sku: 'SKU-123' }] })
    );
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    const results = await provider.search({ query: 'Galaxy S24' });
    expect(results).toHaveLength(0);
  });

  it('keeps the product but drops an off-host URL', async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      jsonResponse({
        products: [{ ...BB_PRODUCT, url: 'https://www.amazon.com/dp/B012345678' }],
      })
    );
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    const results = await provider.search({ query: 'Galaxy S24' });
    expect(results).toHaveLength(1);
    expect(results[0].externalId).toBe('6413523');
    expect(results[0].url).toBeUndefined();
  });

  it('keeps the product but drops a Best Buy search-page URL', async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      jsonResponse({
        products: [
          { ...BB_PRODUCT, url: 'https://www.bestbuy.com/site/searchpage.jsp?st=galaxy' },
        ],
      })
    );
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    const results = await provider.search({ query: 'Galaxy S24' });
    expect(results).toHaveLength(1);
    expect(results[0].url).toBeUndefined();
  });

  it('keeps a valid Best Buy product-page URL', async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      jsonResponse({ products: [BB_PRODUCT] })
    );
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    const results = await provider.search({ query: 'Galaxy S24' });
    expect(results).toHaveLength(1);
    expect(results[0].url).toBe(BB_PRODUCT.url);
  });
});

// ---------------------------------------------------------------------------
// Walmart
// ---------------------------------------------------------------------------

const WM_ITEM = {
  itemId: 123456789,
  name: 'Samsung Galaxy S24 Ultra 256GB (Unlocked) - Titanium Black',
  upc: '036000291452',
  salePrice: 1199.99,
  msrp: 1299.99,
  categoryPath: 'Electronics > Cell Phones > Unlocked Phones',
  longDescription: 'A flagship phone.',
  thumbnailImage: 'https://i5.walmartimages.com/seo/test-image.jpg',
  productUrl: 'https://www.walmart.com/ip/test-item/123456789',
  availableOnline: true,
};

const { privateKey: WM_TEST_PRIVATE_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('Phase 2 — Walmart mapper: SKU + URL validation', () => {
  beforeEach(() => {
    process.env.WALMART_CONSUMER_ID = 'walmart-test-consumer-000';
    process.env.WALMART_PRIVATE_KEY = WM_TEST_PRIVATE_KEY;
    resetWalmartThrottleForTests();
  });

  afterEach(() => {
    delete process.env.WALMART_CONSUMER_ID;
    delete process.env.WALMART_PRIVATE_KEY;
  });

  it('skips a row whose item id is not numeric', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({ totalResults: 1, items: [{ ...WM_ITEM, itemId: 'WM-1' }] })
    );
    const provider = new WalmartProvider({ fetchFn: fetchFn as unknown as typeof fetch });
    const results = await provider.search({ query: 'Galaxy S24' });
    expect(results).toHaveLength(0);
  });

  it('keeps the product but drops an off-host URL', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        totalResults: 1,
        items: [{ ...WM_ITEM, productUrl: 'https://www.target.com/p/x/1' }],
      })
    );
    const provider = new WalmartProvider({ fetchFn: fetchFn as unknown as typeof fetch });
    const results = await provider.search({ query: 'Galaxy S24' });
    expect(results).toHaveLength(1);
    expect(results[0].externalId).toBe('123456789');
    expect(results[0].url).toBeUndefined();
  });

  it('keeps the product but drops a Walmart search-page URL', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        totalResults: 1,
        items: [{ ...WM_ITEM, productUrl: 'https://www.walmart.com/search?q=galaxy' }],
      })
    );
    const provider = new WalmartProvider({ fetchFn: fetchFn as unknown as typeof fetch });
    const results = await provider.search({ query: 'Galaxy S24' });
    expect(results).toHaveLength(1);
    expect(results[0].url).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// eBay — observed currency + URL validation
// ---------------------------------------------------------------------------

const TOKEN_BODY = { access_token: 'ebay-test-token-000', expires_in: 7200 };

function ebayFetch(searchBody: unknown) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('oauth2/token')) return jsonResponse(TOKEN_BODY);
    if (url.includes('item_summary/search')) return jsonResponse(searchBody);
    return new Response('Not found', { status: 404 });
  });
}

describe('Phase 2 — eBay mapper: observed currency + URL validation', () => {
  beforeEach(() => {
    process.env.EBAY_CLIENT_ID = 'ebay-test-client-id';
    process.env.EBAY_CLIENT_SECRET = 'ebay-test-client-secret';
    resetEbayTokenCacheForTests();
  });

  afterEach(() => {
    delete process.env.EBAY_CLIENT_ID;
    delete process.env.EBAY_CLIENT_SECRET;
    resetEbayTokenCacheForTests();
  });

  it('skips a listing with no currency instead of recording it as USD', async () => {
    const listings = {
      itemSummaries: [
        {
          itemId: 'v1|9|0',
          title: 'Priced but currency-less listing',
          price: { value: '49.99', currency: null },
          condition: 'NEW',
          itemWebUrl: 'https://www.ebay.com/itm/9',
        },
        {
          itemId: 'v1|1|0',
          title: 'Apple MacBook Air 13 M4 (2025)',
          price: { value: '899.00', currency: 'USD' },
          condition: 'NEW',
          itemWebUrl: 'https://www.ebay.com/itm/1',
        },
      ],
    };
    const provider = new EbayProvider({ fetchFn: ebayFetch(listings) as unknown as typeof fetch });
    const results = await provider.search({ query: 'MacBook Air' });
    expect(results).toHaveLength(1);
    expect(results[0].externalId).toBe('v1|1|0');
    expect(results[0].currency).toBe('USD');
  });

  it('keeps the product but drops an off-host item URL', async () => {
    const listings = {
      itemSummaries: [
        {
          itemId: 'v1|1|0',
          title: 'Apple MacBook Air 13 M4 (2025)',
          price: { value: '899.00', currency: 'USD' },
          condition: 'NEW',
          itemWebUrl: 'https://www.amazon.com/dp/B012345678',
        },
      ],
    };
    const provider = new EbayProvider({ fetchFn: ebayFetch(listings) as unknown as typeof fetch });
    const results = await provider.search({ query: 'MacBook Air' });
    expect(results).toHaveLength(1);
    expect(results[0].url).toBeUndefined();
  });
});
