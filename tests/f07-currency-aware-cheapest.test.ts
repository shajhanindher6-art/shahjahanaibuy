/**
 * H-06 Task 5 (F-07) — currency-aware cheapest-price regression tests.
 *
 * Owner-approved rule under test (services/products.ts,
 * getLowestMerchantPrices, Task 1 contract):
 *   1. Cheapest retailer shown separately for each original currency.
 *   2. FX-estimated USD comparison optionally shown, marked "≈".
 *   3. FX source + feed date shown wherever an estimate is shown.
 *   4. Original retailer price/currency never overwritten.
 *   5. Unknown currency or missing/stale/invalid FX → estimate
 *      suppressed. Never guessed.
 *
 * The old shape had ONE bare `price: number` chosen by sorting raw
 * prices across mixed currencies — €90 "beat" $100 while converting
 * above it. These tests pin the new contract: one entry per
 * currency, original prices intact, estimates approximate and
 * labelled, suppression explicit.
 *
 * No network, no DB: the Supabase client is the shared
 * filter-faithful fake (tests/helpers/fake-supabase.ts) and the FX
 * feed is mocked per test via vi.mock('@/services/fx-rates').
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getLowestMerchantPrices,
  FX_ESTIMATE_STALE_AFTER_MS,
  type CheapestPriceInCurrency,
  type LowestMerchantPrice,
} from '@/services/products';
import {
  cheapestEntries,
  firstCheapestEntry,
  lowestEstimatedUsd,
  recordedUsdEntry,
  fxEstimateLabel,
  fxEstimateLine,
  formatAmountInCurrency,
  CURRENCY_NOT_RECORDED_LABEL,
} from '@/lib/cheapest-price';
import { buildProductJsonLd, type ProductSeoData } from '@/lib/product-seo';
import type { FxRateSet, FxSource } from '@/services/fx-rates';
import type { CurrencyCode } from '@/services/currency';
import type { AnySupabaseClient } from '@/lib/supabase/types';
import { createFakeSupabaseClient } from '@/tests/helpers/fake-supabase';

// --- FX feed mock -----------------------------------------------------------
// getFxRates() is called once per getLowestMerchantPrices call. The
// mock returns whatever the test sets — a live set, a static set,
// or throws (feed down) — so no test ever touches the network.
const mockFx = vi.hoisted(() => ({
  rates: null as FxRateSet | null,
  throwOnCall: false,
}));

vi.mock('@/services/fx-rates', () => ({
  getFxRates: vi.fn(async (): Promise<FxRateSet> => {
    if (mockFx.throwOnCall) throw new Error('FX feed down (test)');
    if (!mockFx.rates) throw new Error('no mock FX rates set (test)');
    return mockFx.rates;
  }),
}));

function liveFxRates(
  rates: Partial<Record<CurrencyCode, number>>,
  fetchedAt: string | null,
  source: FxSource = 'live'
): FxRateSet {
  return { base: 'USD', rates, source, fetchedAt, provider: 'open.er-api.com' };
}

/** Fresh live feed (1h old — inside the 36h stale bound), EUR 0.85/USD. */
function freshLiveRates(): FxRateSet {
  return liveFxRates(
    { USD: 1, EUR: 0.85 },
    new Date(Date.now() - 60 * 60 * 1000).toISOString()
  );
}

// --- Fake Supabase seed -----------------------------------------------------

const CURRENCIES = [
  { id: 'cur-usd', code: 'USD' },
  { id: 'cur-eur', code: 'EUR' },
];

type ListingSeed = Record<string, unknown>;

function listing(overrides: ListingSeed): ListingSeed {
  return {
    product_id: 'p-1',
    merchant_id: 'm-amazon',
    price: 100,
    compare_at_price: null,
    currency_id: 'cur-usd',
    in_stock: true,
    deleted_at: null,
    price_verification_status: null,
    price_source: null,
    price_verified_at: null,
    ...overrides,
  };
}

function pricesClient(rows: ListingSeed[]) {
  return createFakeSupabaseClient({
    currencies: CURRENCIES,
    merchant_products: rows,
  }) as unknown as AnySupabaseClient;
}

function entryFor(
  lowest: LowestMerchantPrice | undefined,
  currencyCode: string
): CheapestPriceInCurrency | undefined {
  return cheapestEntries(lowest).find((e) => e.currencyCode === currencyCode);
}

beforeEach(() => {
  mockFx.rates = freshLiveRates();
  mockFx.throwOnCall = false;
});

describe('F-07 (a) mixed currencies — €90 never beats $100 as a single cheapest', () => {
  // EUR 90 at 0.85 EUR/USD converts to ≈ $105.88 — ABOVE the $100
  // USD listing. The old bare-price sort returned €90 as "the
  // cheapest"; the new contract must not.
  const mixedRows = [
    listing({ merchant_id: 'm-amazon-eu', price: 90, currency_id: 'cur-eur' }),
    listing({ merchant_id: 'm-other-eu', price: 95, currency_id: 'cur-eur' }),
    listing({ merchant_id: 'm-amazon', price: 100, currency_id: 'cur-usd' }),
    listing({ merchant_id: 'm-bestbuy', price: 120, currency_id: 'cur-usd' }),
  ];

  it('returns one entry per currency, original prices intact', async () => {
    const prices = await getLowestMerchantPrices(pricesClient(mixedRows), ['p-1']);
    const lowest = prices.get('p-1');
    expect(lowest).toBeDefined();
    expect(cheapestEntries(lowest)).toHaveLength(2);
    // No single bare price exists any more — the old `.price`
    // field is gone, so nothing can read €90 as "the price".
    expect(lowest as unknown as Record<string, unknown>).not.toHaveProperty('price');
    const eur = entryFor(lowest, 'EUR');
    const usd = entryFor(lowest, 'USD');
    expect(eur?.price).toBe(90);
    expect(eur?.currencyCode).toBe('EUR');
    expect(usd?.price).toBe(100);
    expect(usd?.currencyCode).toBe('USD');
    expect(lowest?.merchantCount).toBe(4);
  });

  it('the USD 100 entry wins the FX-estimated comparison, not €90', async () => {
    const prices = await getLowestMerchantPrices(pricesClient(mixedRows), ['p-1']);
    const lowest = prices.get('p-1');
    const eur = entryFor(lowest, 'EUR');
    const usd = entryFor(lowest, 'USD');
    // €90 converts ABOVE $100 — the estimate says so explicitly.
    expect(eur?.estimatedUsd).toBe(105.88);
    expect(usd?.estimatedUsd).toBe(100);
    expect(lowestEstimatedUsd(lowest)).toBe(100);
    // Entries sort by estimate ascending: the USD entry is first.
    expect(firstCheapestEntry(lowest)?.currencyCode).toBe('USD');
    expect(firstCheapestEntry(lowest)?.price).toBe(100);
    // And the EUR entry is never first, under any reading.
    expect(cheapestEntries(lowest)[0]?.currencyCode).not.toBe('EUR');
  });

  it('formats each original price in its own currency', async () => {
    const prices = await getLowestMerchantPrices(pricesClient(mixedRows), ['p-1']);
    const lowest = prices.get('p-1');
    expect(formatAmountInCurrency(entryFor(lowest, 'EUR')?.price ?? 0, 'EUR')).toBe('€90.00');
    expect(formatAmountInCurrency(entryFor(lowest, 'USD')?.price ?? 0, 'USD')).toBe('$100.00');
  });
});

describe('F-07 (b) per-currency cheapest selection', () => {
  it('two listings in one currency pick the lower one; each currency gets its own entry', async () => {
    const prices = await getLowestMerchantPrices(
      pricesClient([
        listing({ merchant_id: 'm-amazon-eu', price: 95, currency_id: 'cur-eur' }),
        listing({ merchant_id: 'm-cheap-eu', price: 90, currency_id: 'cur-eur' }),
        listing({ merchant_id: 'm-bestbuy', price: 120, currency_id: 'cur-usd' }),
        listing({ merchant_id: 'm-amazon', price: 100, currency_id: 'cur-usd' }),
      ]),
      ['p-1']
    );
    const lowest = prices.get('p-1');
    expect(cheapestEntries(lowest)).toHaveLength(2);
    const eur = entryFor(lowest, 'EUR');
    expect(eur?.price).toBe(90);
    expect(eur?.merchantId).toBe('m-cheap-eu');
    expect(eur?.merchantCount).toBe(2);
    const usd = entryFor(lowest, 'USD');
    expect(usd?.price).toBe(100);
    expect(usd?.merchantId).toBe('m-amazon');
    expect(usd?.merchantCount).toBe(2);
  });

  it('out-of-stock rows never become a currency cheapest', async () => {
    const prices = await getLowestMerchantPrices(
      pricesClient([
        listing({ merchant_id: 'm-amazon-eu', price: 80, currency_id: 'cur-eur', in_stock: false }),
        listing({ merchant_id: 'm-cheap-eu', price: 90, currency_id: 'cur-eur' }),
      ]),
      ['p-1']
    );
    const eur = entryFor(prices.get('p-1'), 'EUR');
    expect(eur?.price).toBe(90);
    expect(eur?.merchantCount).toBe(1);
  });
});

describe('F-07 (c) valid FX estimate — approximate, sourced, dated', () => {
  it('live estimate carries source + feed date and renders with "≈"', async () => {
    const feedAt = mockFx.rates?.fetchedAt ?? '';
    const prices = await getLowestMerchantPrices(
      pricesClient([listing({ merchant_id: 'm-amazon-eu', price: 90, currency_id: 'cur-eur' })]),
      ['p-1']
    );
    const eur = entryFor(prices.get('p-1'), 'EUR');
    expect(eur?.estimatedUsd).toBe(105.88);
    expect(eur?.fxSource).toBe('live');
    expect(eur?.fxFetchedAt).toBe(feedAt);
    expect(eur?.fxApproximate).toBe(true);
    expect(eur?.fxSuppressedReason).toBeUndefined();
    // The label carries the source AND the feed date — the date
    // is rendered, not just stored.
    const expectedDate = new Date(feedAt).toLocaleDateString('en-US', { dateStyle: 'medium' });
    expect(fxEstimateLabel(eur!)).toContain('live daily rate');
    expect(fxEstimateLabel(eur!)).toContain(expectedDate);
    const line = fxEstimateLine(eur!);
    expect(line).toContain('≈ $105.88');
    expect(line).toContain('live daily rate');
    expect(line).toContain(expectedDate);
  });

  it('static estimate carries the static-rate caveat', async () => {
    mockFx.rates = liveFxRates({ USD: 1, EUR: 0.85 }, null, 'static');
    const prices = await getLowestMerchantPrices(
      pricesClient([listing({ merchant_id: 'm-amazon-eu', price: 90, currency_id: 'cur-eur' })]),
      ['p-1']
    );
    const eur = entryFor(prices.get('p-1'), 'EUR');
    expect(eur?.estimatedUsd).toBe(105.88);
    expect(eur?.fxSource).toBe('static');
    expect(eur?.fxFetchedAt).toBeNull();
    expect(eur?.fxApproximate).toBe(true);
    expect(fxEstimateLine(eur!)).toContain('≈ $105.88');
    expect(fxEstimateLine(eur!)).toContain('approx. static rate');
  });

  it('recorded USD is exact — no "≈", no source, no estimate line', async () => {
    const prices = await getLowestMerchantPrices(
      pricesClient([listing({ merchant_id: 'm-amazon', price: 100, currency_id: 'cur-usd' })]),
      ['p-1']
    );
    const usd = entryFor(prices.get('p-1'), 'USD');
    expect(usd?.currencyAssumed).toBe(false);
    expect(usd?.estimatedUsd).toBe(100);
    expect(usd?.fxApproximate).toBe(false);
    expect(usd?.fxSource).toBeNull();
    expect(usd?.fxFetchedAt).toBeNull();
    expect(fxEstimateLabel(usd!)).toBeNull();
    expect(fxEstimateLine(usd!)).toBeNull();
    expect(recordedUsdEntry(prices.get('p-1'))?.price).toBe(100);
  });
});

describe('F-07 (d) stale FX — live rate older than 36h suppresses the estimate', () => {
  it('48h-old live feed → fx-stale, USD identity untouched', async () => {
    expect(FX_ESTIMATE_STALE_AFTER_MS).toBe(36 * 60 * 60 * 1000);
    mockFx.rates = liveFxRates(
      { USD: 1, EUR: 0.85 },
      new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
    );
    const prices = await getLowestMerchantPrices(
      pricesClient([
        listing({ merchant_id: 'm-amazon-eu', price: 90, currency_id: 'cur-eur' }),
        listing({ merchant_id: 'm-amazon', price: 100, currency_id: 'cur-usd' }),
      ]),
      ['p-1']
    );
    const eur = entryFor(prices.get('p-1'), 'EUR');
    expect(eur?.price).toBe(90);
    expect(eur?.estimatedUsd).toBeNull();
    expect(eur?.fxSuppressedReason).toBe('fx-stale');
    expect(eur?.fxSource).toBeNull();
    expect(eur?.fxFetchedAt).toBeNull();
    expect(fxEstimateLine(eur!)).toBeNull();
    // The recorded USD entry needs no rate, so it still estimates.
    const usd = entryFor(prices.get('p-1'), 'USD');
    expect(usd?.estimatedUsd).toBe(100);
    // With the EUR estimate suppressed, the only comparison left
    // is the USD one — and the suppressed entry sorts last.
    expect(lowestEstimatedUsd(prices.get('p-1'))).toBe(100);
    expect(cheapestEntries(prices.get('p-1')).at(-1)?.currencyCode).toBe('EUR');
  });

  it('unparseable live feed date fails closed to fx-stale', async () => {
    mockFx.rates = liveFxRates({ USD: 1, EUR: 0.85 }, 'not-a-date');
    const prices = await getLowestMerchantPrices(
      pricesClient([listing({ merchant_id: 'm-amazon-eu', price: 90, currency_id: 'cur-eur' })]),
      ['p-1']
    );
    const eur = entryFor(prices.get('p-1'), 'EUR');
    expect(eur?.estimatedUsd).toBeNull();
    expect(eur?.fxSuppressedReason).toBe('fx-stale');
  });
});

describe('F-07 (e) missing / invalid FX — suppressed, never guessed', () => {
  it('feed down entirely → fx-unavailable', async () => {
    mockFx.throwOnCall = true;
    const prices = await getLowestMerchantPrices(
      pricesClient([listing({ merchant_id: 'm-amazon-eu', price: 90, currency_id: 'cur-eur' })]),
      ['p-1']
    );
    const eur = entryFor(prices.get('p-1'), 'EUR');
    expect(eur?.price).toBe(90);
    expect(eur?.estimatedUsd).toBeNull();
    expect(eur?.fxSuppressedReason).toBe('fx-unavailable');
    expect(fxEstimateLine(eur!)).toBeNull();
  });

  it('no EUR rate in the set → unsupported-currency', async () => {
    mockFx.rates = liveFxRates({ USD: 1 }, new Date().toISOString());
    const prices = await getLowestMerchantPrices(
      pricesClient([listing({ merchant_id: 'm-amazon-eu', price: 90, currency_id: 'cur-eur' })]),
      ['p-1']
    );
    const eur = entryFor(prices.get('p-1'), 'EUR');
    expect(eur?.estimatedUsd).toBeNull();
    expect(eur?.fxSuppressedReason).toBe('unsupported-currency');
  });

  it('non-positive EUR rate → unsupported-currency', async () => {
    mockFx.rates = liveFxRates({ USD: 1, EUR: 0 }, new Date().toISOString());
    const prices = await getLowestMerchantPrices(
      pricesClient([listing({ merchant_id: 'm-amazon-eu', price: 90, currency_id: 'cur-eur' })]),
      ['p-1']
    );
    const eur = entryFor(prices.get('p-1'), 'EUR');
    expect(eur?.estimatedUsd).toBeNull();
    expect(eur?.fxSuppressedReason).toBe('unsupported-currency');
  });
});

describe('F-07 (f) unknown currency — never a silent USD', () => {
  it('NULL currency_id → assumed USD, flagged, estimate is the price itself', async () => {
    const prices = await getLowestMerchantPrices(
      pricesClient([listing({ merchant_id: 'm-amazon', price: 999, currency_id: null })]),
      ['p-1']
    );
    const entry = entryFor(prices.get('p-1'), 'USD');
    expect(entry?.price).toBe(999);
    expect(entry?.currencyCode).toBe('USD');
    expect(entry?.currencyAssumed).toBe(true);
    expect(entry?.unknownCurrencyId).toBe(false);
    // Identity estimate (no rate consumed) — but approximate,
    // because the currency itself is assumed, not recorded.
    expect(entry?.estimatedUsd).toBe(999);
    expect(entry?.fxApproximate).toBe(true);
    expect(entry?.fxSource).toBeNull();
    expect(fxEstimateLabel(entry!)).toBe(CURRENCY_NOT_RECORDED_LABEL);
    // An assumed-USD entry is NOT a recorded USD entry.
    expect(recordedUsdEntry(prices.get('p-1'))).toBeNull();
  });

  it('unresolvable currency_id → unknown, estimate suppressed', async () => {
    const prices = await getLowestMerchantPrices(
      pricesClient([
        listing({ merchant_id: 'm-amazon', price: 999, currency_id: 'cur-gone' }),
      ]),
      ['p-1']
    );
    const entry = entryFor(prices.get('p-1'), 'USD');
    expect(entry?.price).toBe(999);
    expect(entry?.currencyAssumed).toBe(true);
    expect(entry?.unknownCurrencyId).toBe(true);
    expect(entry?.estimatedUsd).toBeNull();
    expect(entry?.fxSuppressedReason).toBe('unknown-currency');
    expect(fxEstimateLine(entry!)).toBeNull();
    expect(recordedUsdEntry(prices.get('p-1'))).toBeNull();
  });
});

describe('F-07 (g) JSON-LD currency honesty (buildProductJsonLd)', () => {
  const fresh = new Date().toISOString();
  function seo(overrides: Partial<ProductSeoData>): ProductSeoData {
    return {
      id: 'p-1',
      name: 'MacBook Air 13',
      slug: 'macbook-air-13',
      description: 'Apple MacBook Air 13.',
      brand: 'Apple',
      category: 'Laptops',
      imageUrl: null,
      gtin: null,
      lowestPrice: null,
      priceCurrency: null,
      priceCurrencyAssumed: false,
      dataFreshness: fresh,
      priceValidUntil: null,
      inStock: true,
      averageRating: 0,
      reviewCount: 0,
      ...overrides,
    };
  }

  /** The Product node of the emitted @graph, or null. */
  function productNode(jsonLd: string): Record<string, unknown> | null {
    const doc = JSON.parse(jsonLd) as { '@graph': Array<Record<string, unknown>> };
    return doc['@graph'].find((n) => n['@type'] === 'Product') ?? null;
  }

  it('single recorded currency: priceCurrency follows the stored code', () => {
    const node = productNode(
      buildProductJsonLd(
        seo({ lowestPrice: 90, priceCurrency: 'EUR', priceCurrencyAssumed: false }),
        'https://example.com',
        new Date()
      )
    );
    const offers = node?.offers as { price?: number; priceCurrency?: string } | undefined;
    expect(offers?.price).toBe(90);
    expect(offers?.priceCurrency).toBe('EUR');
  });

  it('mixed currencies suppress the Offer entirely (no guessed currency)', () => {
    // What lib/product-seo-server.ts produces for a mixed product:
    // no single recorded price, so lowestPrice/priceCurrency null.
    const node = productNode(
      buildProductJsonLd(
        seo({ lowestPrice: null, priceCurrency: null, priceCurrencyAssumed: true }),
        'https://example.com',
        new Date()
      )
    );
    expect(node?.offers).toBeUndefined();
    expect(JSON.stringify(node)).not.toContain('priceCurrency');
  });

  it('assumed currency suppresses the Offer even when a price is present', () => {
    const node = productNode(
      buildProductJsonLd(
        seo({ lowestPrice: 999, priceCurrency: 'USD', priceCurrencyAssumed: true }),
        'https://example.com',
        new Date()
      )
    );
    expect(node?.offers).toBeUndefined();
    expect(JSON.stringify(node)).not.toContain('"priceCurrency":"USD"');
  });
});

describe('F-07 (h) discount / compare-at stays within one currency', () => {
  it('each entry discounts against its own currency compare-at only', async () => {
    const prices = await getLowestMerchantPrices(
      pricesClient([
        listing({
          merchant_id: 'm-amazon-eu',
          price: 90,
          compare_at_price: 120,
          currency_id: 'cur-eur',
        }),
        listing({
          merchant_id: 'm-amazon',
          price: 100,
          compare_at_price: 110,
          currency_id: 'cur-usd',
        }),
      ]),
      ['p-1']
    );
    const eur = entryFor(prices.get('p-1'), 'EUR');
    const usd = entryFor(prices.get('p-1'), 'USD');
    // €90 vs €120 = 25% — computed from the EUR row only.
    expect(eur?.compareAtPrice).toBe(120);
    expect(eur?.discountPercent).toBe(25);
    // $100 vs $110 = 9.1% — computed from the USD row only.
    expect(usd?.compareAtPrice).toBe(110);
    expect(usd?.discountPercent).toBe(9.1);
  });

  it('compare-at equal to the price → no saving, never a cross-currency discount', async () => {
    const prices = await getLowestMerchantPrices(
      pricesClient([
        listing({
          merchant_id: 'm-amazon-eu',
          price: 90,
          compare_at_price: 90,
          currency_id: 'cur-eur',
        }),
      ]),
      ['p-1']
    );
    const eur = entryFor(prices.get('p-1'), 'EUR');
    expect(eur?.discountPercent).toBeNull();
  });
});
