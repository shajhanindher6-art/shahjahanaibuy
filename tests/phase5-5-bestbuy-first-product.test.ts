import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BestBuyProvider,
  resetBestBuyThrottleForTests,
} from '@/services/providers/bestbuy-provider';
import { ProviderFetchError } from '@/services/providers/errors';
import {
  linkBestBuySources,
  type BestBuySourceSearch,
} from '@/services/bestbuy-source-link';
import {
  gateInputFromBestBuyProduct,
  validateBestBuyCandidate,
  validateBestBuyFetchEnvelope,
  validateBestBuySearchEnvelope,
} from '@/services/bestbuy-validation';
import { assessVerificationReadiness } from '@/lib/verification/verification-gate';
import type { RawProductData } from '@/services/providers/types';
import { resetProviderBudgets } from '@/services/provider-budget';

// Phase 5.5 (Task E) — Best Buy first-product readiness.
// Fixtures only, never a live key or a live call: the key below
// is a fake test value ('bb-test-key-...'), no test here touches
// the network. Covers: malformed provider responses rejected,
// currency + price validation, ambiguous/incomplete matches
// rejected with skipped-review preserved, uncertain matches
// never verifying, each of the 7 required gate legs + the 2
// warning legs exercised from the Best Buy path, and
// fetchTimestampAssumed honesty (no fabricated fetch time
// before migration 073).

const TEST_KEY = 'bb-test-key-000';

const PRODUCT = {
  sku: 6413523,
  name: 'Samsung Galaxy S24 Ultra 256GB (Unlocked) - Titanium Black',
  manufacturer: 'Samsung',
  modelNumber: 'SM-S928UZKAXAA',
  // GS1-valid UPC-A (check digit verified against lib/gtin.ts).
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

function setKey(): void {
  process.env.BESTBUY_API_KEY = TEST_KEY;
}

function providerWith(fetchMock: ReturnType<typeof vi.fn>): BestBuyProvider {
  return new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
}

/** A valid Best Buy row, as the provider maps it. */
function bbProduct(overrides: Partial<RawProductData> = {}): RawProductData {
  return {
    externalId: '6413523',
    retailerSlug: 'bestbuy',
    name: 'Samsung Galaxy S24 Ultra 256GB (Unlocked) - Titanium Black',
    brand: 'Samsung',
    gtin: '036000291452',
    modelNumber: 'SM-S928UZKAXAA',
    price: 1199.99,
    currency: 'USD',
    availability: 'in_stock',
    url: 'https://www.bestbuy.com/site/samsung-galaxy-s24-ultra/6413523.p?skuId=6413523',
    images: ['https://pisces.bbystatic.com/image2/BestBuy_US/images/products/6413/6413523_sd.jpg'],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// A. Malformed provider responses are rejected, never trusted
// ---------------------------------------------------------------------------

describe('Best Buy — malformed provider responses rejected', () => {
  beforeEach(() => {
    setKey();
    resetBestBuyThrottleForTests();
  });

  afterEach(() => {
    delete process.env.BESTBUY_API_KEY;
  });

  it('a search response whose products is not a list is a fetch error', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ products: 'not-a-list' }));
    await expect(providerWith(fetchMock).search({ query: 'samsung' })).rejects.toBeInstanceOf(
      ProviderFetchError
    );
  });

  it('a search response that is a top-level array is a fetch error, not an empty success', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([PRODUCT]));
    await expect(providerWith(fetchMock).search({ query: 'samsung' })).rejects.toBeInstanceOf(
      ProviderFetchError
    );
  });

  it('a search response that is a scalar is a fetch error', async () => {
    const fetchMock = vi.fn(async () => jsonResponse('just a string'));
    await expect(providerWith(fetchMock).search({ query: 'samsung' })).rejects.toBeInstanceOf(
      ProviderFetchError
    );
  });

  it('search rows that are not objects are dropped, never mapped', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ products: [null, 'junk', 42, { ...PRODUCT, sku: 9999999 }] })
    );
    const results = await providerWith(fetchMock).search({ query: 'samsung' });
    expect(results).toHaveLength(1);
    expect(results[0]?.externalId).toBe('9999999');
  });

  it('a fetch response that is a top-level array is a fetch error, not silent not-found', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([PRODUCT]));
    await expect(
      providerWith(fetchMock).fetch({ externalId: '6413523', retailerSlug: 'bestbuy' })
    ).rejects.toBeInstanceOf(ProviderFetchError);
  });

  it('a fetch response whose wrapped products is not a list is a fetch error', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ products: 'not-a-list' }));
    await expect(
      providerWith(fetchMock).fetch({ externalId: '6413523', retailerSlug: 'bestbuy' })
    ).rejects.toBeInstanceOf(ProviderFetchError);
  });

  it('a fetch wrapped in an empty products list is not-found (null), not an error', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ products: [] }));
    const result = await providerWith(fetchMock).fetch({
      externalId: '6413523',
      retailerSlug: 'bestbuy',
    });
    expect(result).toBeNull();
  });

  it('a fetch wrapped in a one-item products list maps the item', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ products: [PRODUCT] }));
    const result = await providerWith(fetchMock).fetch({
      externalId: '6413523',
      retailerSlug: 'bestbuy',
    });
    expect(result?.externalId).toBe('6413523');
    expect(result?.price).toBe(1199.99);
  });

  it('the envelope validators reject non-objects directly (unit)', () => {
    expect(validateBestBuySearchEnvelope([PRODUCT]).ok).toBe(false);
    expect(validateBestBuySearchEnvelope({}).ok).toBe(false);
    expect(validateBestBuySearchEnvelope({ products: [PRODUCT] }).ok).toBe(true);
    expect(validateBestBuyFetchEnvelope([PRODUCT]).ok).toBe(false);
    expect(validateBestBuyFetchEnvelope({ products: 'x' }).ok).toBe(false);
    expect(validateBestBuyFetchEnvelope(PRODUCT).ok).toBe(true);
    expect(validateBestBuyFetchEnvelope({ products: [] }).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// B. Price validation at the provider (zero / negative / missing)
// ---------------------------------------------------------------------------

describe('Best Buy — price validation at the provider', () => {
  beforeEach(() => {
    setKey();
    resetBestBuyThrottleForTests();
  });

  afterEach(() => {
    delete process.env.BESTBUY_API_KEY;
  });

  it('a row with sale 0 and regular 0 is dropped (no displayable price)', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ products: [{ ...PRODUCT, salePrice: 0, regularPrice: 0 }] })
    );
    expect(await providerWith(fetchMock).search({ query: 'samsung' })).toEqual([]);
  });

  it('a row with sale 0 falls back to the list price, never records $0', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ products: [{ ...PRODUCT, salePrice: 0, regularPrice: 1199.99 }] })
    );
    const results = await providerWith(fetchMock).search({ query: 'samsung' });
    expect(results).toHaveLength(1);
    expect(results[0]?.price).toBe(1199.99);
  });

  it('a negative sale price with no list price is dropped', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ products: [{ ...PRODUCT, salePrice: -5, regularPrice: null }] })
    );
    expect(await providerWith(fetchMock).search({ query: 'samsung' })).toEqual([]);
  });

  it('a missing price on both legs is dropped', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ products: [{ ...PRODUCT, salePrice: null, regularPrice: null }] })
    );
    expect(await providerWith(fetchMock).search({ query: 'samsung' })).toEqual([]);
  });

  it('a MAP-restricted row with a zero list price is dropped, never $0', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        products: [{ ...PRODUCT, salePrice: 999.99, regularPrice: 0, priceRestriction: 'MAP' }],
      })
    );
    expect(await providerWith(fetchMock).search({ query: 'samsung' })).toEqual([]);
  });

  it('a single-SKU fetch of a $0 row is not-found (null), not a $0 product', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ ...PRODUCT, salePrice: 0, regularPrice: 0 })
    );
    const result = await providerWith(fetchMock).fetch({
      externalId: '6413523',
      retailerSlug: 'bestbuy',
    });
    expect(result).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// C. Currency + price + SKU + URL validation on the candidate
// ---------------------------------------------------------------------------

describe('Best Buy — candidate validation (currency, price, SKU, URL)', () => {
  it('a complete valid candidate passes', () => {
    expect(validateBestBuyCandidate(bbProduct()).valid).toBe(true);
  });

  it('rejects a zero price', () => {
    const check = validateBestBuyCandidate(bbProduct({ price: 0 }));
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/invalid-price/);
  });

  it('rejects a negative price', () => {
    const check = validateBestBuyCandidate(bbProduct({ price: -5 }));
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/invalid-price/);
  });

  it('rejects a NaN price', () => {
    const check = validateBestBuyCandidate(bbProduct({ price: Number.NaN }));
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/invalid-price/);
  });

  it('rejects a missing price', () => {
    const row = { ...bbProduct(), price: undefined as unknown as number };
    const check = validateBestBuyCandidate(row);
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/invalid-price/);
  });

  it('rejects a non-USD currency (EUR is supported elsewhere, never for Best Buy)', () => {
    const check = validateBestBuyCandidate(bbProduct({ currency: 'EUR' }));
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/invalid-currency/);
    expect(check.reason).toMatch(/USD/);
  });

  it('rejects the unknown currency XXX', () => {
    const check = validateBestBuyCandidate(bbProduct({ currency: 'XXX' }));
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/invalid-currency/);
  });

  it('rejects a missing currency', () => {
    const check = validateBestBuyCandidate(bbProduct({ currency: '' }));
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/invalid-currency/);
  });

  it('accepts lowercase usd (normalised, the provider always writes USD)', () => {
    expect(validateBestBuyCandidate(bbProduct({ currency: 'usd' })).valid).toBe(true);
  });

  it('rejects a non-numeric SKU', () => {
    const check = validateBestBuyCandidate(bbProduct({ externalId: 'SKU-123' }));
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/invalid-sku/);
  });

  it('rejects an empty SKU', () => {
    const check = validateBestBuyCandidate(bbProduct({ externalId: '' }));
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/invalid-sku/);
  });

  it('rejects a missing name', () => {
    const check = validateBestBuyCandidate(bbProduct({ name: '   ' }));
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/missing-name/);
  });

  it('rejects an off-host URL', () => {
    const check = validateBestBuyCandidate(bbProduct({ url: 'https://www.amazon.com/dp/B123' }));
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/invalid-url/);
  });

  it('rejects a Best Buy search page as the product URL', () => {
    const check = validateBestBuyCandidate(
      bbProduct({ url: 'https://www.bestbuy.com/site/searchpage.jsp?st=samsung' })
    );
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/invalid-url/);
  });

  it('allows a candidate with no URL (the gate refuses it later, not the link)', () => {
    expect(validateBestBuyCandidate({ ...bbProduct(), url: undefined }).valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// D. Link step: invalid candidates dropped, ambiguous held for review
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

class Builder {
  private filters: Array<(row: Row) => boolean> = [];
  private eqFields: Set<string> = new Set();
  private limitN: number | null = null;
  private orderField: string | null = null;
  private orderAsc = true;
  private mode: 'select' | 'upsert' = 'select';
  private upsertRow: Row | null = null;
  private upsertConflict: string | null = null;
  private singleMode: 'maybeSingle' | null = null;
  private selectCols: string | null = null;

  constructor(
    private table: Row[],
    private tableName: string,
    private opts: { nullableLastFetched?: boolean }
  ) {}

  select(cols?: string): this {
    this.selectCols = cols ?? null;
    return this;
  }
  eq(field: string, value: unknown): this {
    this.eqFields.add(field);
    this.filters.push((r) => r[field] === value);
    return this;
  }
  in(field: string, values: unknown[]): this {
    this.filters.push((r) => values.includes(r[field]));
    return this;
  }
  is(field: string, value: unknown): this {
    this.filters.push((r) => (value === null ? r[field] == null : r[field] === value));
    return this;
  }
  order(field: string, opts: { ascending: boolean }): this {
    this.orderField = field;
    this.orderAsc = opts.ascending;
    return this;
  }
  limit(n: number): this {
    this.limitN = n;
    return this;
  }
  maybeSingle(): this {
    this.singleMode = 'maybeSingle';
    return this;
  }
  upsert(row: Row, opts?: { onConflict?: string }): this {
    this.mode = 'upsert';
    this.upsertRow = row;
    this.upsertConflict = opts?.onConflict ?? null;
    return this;
  }

  private run(): { data: Row[] | Row | null; error: { code?: string; message: string } | null } {
    if (this.mode === 'upsert' && this.upsertRow) {
      if (
        this.tableName === 'product_sources' &&
        this.upsertRow.last_fetched_at === null &&
        this.opts.nullableLastFetched === false
      ) {
        return {
          data: null,
          error: { code: '23502', message: 'null value in column "last_fetched_at" violates not-null constraint' },
        };
      }
      const row: Row = { id: `fake-${this.table.length + 1}`, ...this.upsertRow };
      if (this.upsertConflict) {
        const [a, b] = this.upsertConflict.split(',');
        const idx = this.table.findIndex((r) => r[a] === row[a] && r[b] === row[b]);
        if (idx >= 0) {
          this.table[idx] = { ...this.table[idx], ...row };
          return { data: [this.table[idx]], error: null };
        }
      }
      this.table.push(row);
      return { data: [row], error: null };
    }
    let rows = this.table.filter((r) => this.filters.every((f) => f(r)));
    if (this.orderField) {
      const field = this.orderField;
      rows = [...rows].sort((x, y) => {
        const a = String(x[field] ?? '');
        const b = String(y[field] ?? '');
        return this.orderAsc ? a.localeCompare(b) : b.localeCompare(a);
      });
    }
    if (this.limitN !== null) rows = rows.slice(0, this.limitN);
    if (this.singleMode === 'maybeSingle') {
      return { data: rows[0] ?? null, error: null };
    }
    return { data: rows, error: null };
  }

  then(
    resolve: (value: { data: Row[] | Row | null; error: { code?: string; message: string } | null }) => void,
    reject?: (err: unknown) => void
  ): void {
    try {
      resolve(this.run());
    } catch (err) {
      if (reject) reject(err);
      else throw err;
    }
  }
}

function makeClient(tables: Record<string, Row[]>, opts: { nullableLastFetched?: boolean } = {}) {
  return {
    from(table: string) {
      const rows = tables[table] ?? (tables[table] = []);
      return new Builder(rows, table, opts);
    },
  };
}

class FakeProvider implements BestBuySourceSearch {
  calls: string[] = [];
  constructor(
    private opts: {
      available?: boolean;
      byUpc?: Map<string, RawProductData[]>;
      byModel?: Map<string, RawProductData[]>;
      byQuery?: Map<string, RawProductData[]>;
    } = {}
  ) {}

  isAvailable(): boolean {
    return this.opts.available ?? true;
  }
  getNotConfiguredReason(): string | null {
    return this.isAvailable() ? null : 'Best Buy has no live price integration: no API key is configured (test).';
  }
  async searchByUpc(upc: string): Promise<RawProductData[]> {
    this.calls.push(`upc:${upc}`);
    return this.opts.byUpc?.get(upc) ?? [];
  }
  async searchByModel(modelNumber: string): Promise<RawProductData[]> {
    this.calls.push(`model:${modelNumber}`);
    return this.opts.byModel?.get(modelNumber) ?? [];
  }
  async search(request: { query: string }): Promise<RawProductData[]> {
    this.calls.push(`query:${request.query}`);
    return this.opts.byQuery?.get(request.query) ?? [];
  }
}

const RETAILER = { id: 'r-bestbuy', slug: 'best-buy', name: 'Best Buy', country: 'US' };

function productRow(overrides: Partial<Row> = {}): Row {
  return {
    id: 'p-s24',
    slug: 'galaxy-s24-ultra',
    name: 'Galaxy S24 Ultra',
    brand: 'Samsung',
    gtin: null,
    deleted_at: null,
    status: 'published',
    ...overrides,
  };
}

describe('linkBestBuySources — invalid candidates never link', () => {
  beforeEach(() => {
    resetProviderBudgets();
    delete process.env.PROVIDER_DAILY_BUDGET_BESTBUY;
  });

  afterEach(() => {
    resetProviderBudgets();
    delete process.env.PROVIDER_DAILY_BUDGET_BESTBUY;
  });

  it('a $0 candidate is dropped: no link, no source row', async () => {
    const provider = new FakeProvider({
      byQuery: new Map([['Galaxy S24 Ultra', [bbProduct({ price: 0 })]]]),
    });
    const sources: Row[] = [];
    const client = makeClient({ retailers: [RETAILER], products: [productRow()], product_sources: sources });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.status).toBe('ok');
    expect(result.linked).toBe(0);
    expect(result.skippedNoMatch).toBe(1);
    expect(result.products[0].outcome).toBe('skipped-no-match');
    expect(sources).toHaveLength(0);
  });

  it('a non-USD candidate is dropped: no link, no source row', async () => {
    const provider = new FakeProvider({
      byQuery: new Map([['Galaxy S24 Ultra', [bbProduct({ currency: 'EUR' })]]]),
    });
    const sources: Row[] = [];
    const client = makeClient({ retailers: [RETAILER], products: [productRow()], product_sources: sources });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.linked).toBe(0);
    expect(result.skippedNoMatch).toBe(1);
    expect(result.products[0].outcome).toBe('skipped-no-match');
    expect(sources).toHaveLength(0);
  });

  it('an off-host-URL candidate is dropped: no link, no source row', async () => {
    const provider = new FakeProvider({
      byQuery: new Map([
        ['Galaxy S24 Ultra', [bbProduct({ url: 'https://www.amazon.com/dp/B123' })]],
      ]),
    });
    const sources: Row[] = [];
    const client = makeClient({ retailers: [RETAILER], products: [productRow()], product_sources: sources });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.linked).toBe(0);
    expect(result.skippedNoMatch).toBe(1);
    expect(sources).toHaveLength(0);
  });

  it('a valid candidate still links when an invalid one is dropped first', async () => {
    const provider = new FakeProvider({
      byQuery: new Map([
        ['Galaxy S24 Ultra', [bbProduct({ price: 0 }), bbProduct()]],
      ]),
    });
    const sources: Row[] = [];
    const client = makeClient({ retailers: [RETAILER], products: [productRow()], product_sources: sources });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.linked).toBe(1);
    expect(result.products[0].outcome).toBe('linked');
    expect(result.products[0].sku).toBe('6413523');
    expect(sources).toHaveLength(1);
  });
});

describe('linkBestBuySources — ambiguous matches held for review', () => {
  beforeEach(() => {
    resetProviderBudgets();
    delete process.env.PROVIDER_DAILY_BUDGET_BESTBUY;
  });

  afterEach(() => {
    resetProviderBudgets();
    delete process.env.PROVIDER_DAILY_BUDGET_BESTBUY;
  });

  it('a below-threshold match is skipped-review, never linked', async () => {
    // Product has 5 name tokens and no brand: the candidate covers
    // 4/5 (0.80) — below the 0.85 auto threshold, so review.
    const provider = new FakeProvider({
      byQuery: new Map([
        [
          'Galaxy S24 Ultra Plus 5G',
          [bbProduct({ name: 'Samsung Galaxy S24 Ultra Plus 256GB' })],
        ],
      ]),
    });
    const sources: Row[] = [];
    const client = makeClient({
      retailers: [RETAILER],
      products: [productRow({ name: 'Galaxy S24 Ultra Plus 5G', brand: null })],
      product_sources: sources,
    });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.linked).toBe(0);
    expect(result.skippedReview).toBe(1);
    expect(result.products[0].outcome).toBe('skipped-review');
    expect(result.products[0].matchReviewRequired).toBe(true);
    expect(sources).toHaveLength(0);
  });

  it('a GTIN-mismatch veto is skipped-review, never linked', async () => {
    const provider = new FakeProvider({
      byUpc: new Map([['036000291452', [bbProduct({ gtin: '012345678905' })]]]),
    });
    const sources: Row[] = [];
    const client = makeClient({
      retailers: [RETAILER],
      products: [productRow({ gtin: '036000291452' })],
      product_sources: sources,
    });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.linked).toBe(0);
    expect(result.skippedReview).toBe(1);
    expect(result.products[0].outcome).toBe('skipped-review');
    expect(sources).toHaveLength(0);
  });

  it('an accessory-word title is skipped-review, never linked', async () => {
    const provider = new FakeProvider({
      byQuery: new Map([
        ['Galaxy S24 Ultra', [bbProduct({ name: 'Samsung Galaxy S24 Ultra Case' })]],
      ]),
    });
    const sources: Row[] = [];
    const client = makeClient({ retailers: [RETAILER], products: [productRow()], product_sources: sources });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.linked).toBe(0);
    expect(result.skippedReview).toBe(1);
    expect(result.products[0].outcome).toBe('skipped-review');
    expect(sources).toHaveLength(0);
  });
});

describe('linkBestBuySources — fetchTimestampAssumed honesty (before 073)', () => {
  beforeEach(() => {
    resetProviderBudgets();
    delete process.env.PROVIDER_DAILY_BUDGET_BESTBUY;
  });

  afterEach(() => {
    resetProviderBudgets();
    delete process.env.PROVIDER_DAILY_BUDGET_BESTBUY;
  });

  it('a link-only row writes last_fetched_at NULL and claims no fetch time', async () => {
    const provider = new FakeProvider({
      byQuery: new Map([['Galaxy S24 Ultra', [bbProduct()]]]),
    });
    const sources: Row[] = [];
    const client = makeClient({ retailers: [RETAILER], products: [productRow()], product_sources: sources });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.linked).toBe(1);
    // The stored row carries NULL — "linked, never fetched" — and
    // the result names no assumption at all.
    expect(sources).toHaveLength(1);
    expect(sources[0].last_fetched_at).toBeNull();
    expect(result.products[0].fetchTimestampAssumed).toBeUndefined();
  });

  it('before 073 the assumption is named, never silent (23502 retry)', async () => {
    const provider = new FakeProvider({
      byQuery: new Map([['Galaxy S24 Ultra', [bbProduct()]]]),
    });
    const sources: Row[] = [];
    const client = makeClient(
      { retailers: [RETAILER], products: [productRow()], product_sources: sources },
      { nullableLastFetched: false }
    );
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.linked).toBe(1);
    expect(result.products[0].fetchTimestampAssumed).toBe(true);
    // The stamped value is the link time, and the flag above says
    // so — it must never be read as a fetch time.
    expect(sources).toHaveLength(1);
    expect(typeof sources[0].last_fetched_at).toBe('string');
    expect(Number.isNaN(Date.parse(String(sources[0].last_fetched_at)))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// E. The 7 required gate legs + 2 warning legs, from the Best Buy path
// ---------------------------------------------------------------------------

const NOW = new Date('2026-11-23T12:00:00.000Z');
const FRESH_OBSERVED_AT = '2026-11-23T11:00:00.000Z';
const STALE_OBSERVED_AT = '2026-11-14T11:00:00.000Z'; // 9 days before NOW (> 7d window)
const VERIFIED_AT = '2026-11-23T12:00:00.000Z';

function gateInput(overrides: Partial<ReturnType<typeof gateInputFromBestBuyProduct>> = {}) {
  return {
    ...gateInputFromBestBuyProduct(bbProduct(), {
      priceObservedAt: FRESH_OBSERVED_AT,
      verifiedAt: VERIFIED_AT,
    }),
    ...overrides,
  };
}

describe('verification gate — all 9 legs from the Best Buy path', () => {
  it('a fully observed Best Buy product passes every leg (ready, no warnings)', () => {
    const input = gateInput();
    expect(input.source).toBe('merchant-feed');
    expect(input.retailerSlug).toBe('best-buy');
    expect(input.sku).toBe('6413523');
    expect(input.currency).toBe('USD');
    const result = assessVerificationReadiness(input, NOW);
    expect(result.ready).toBe(true);
    expect(result.missingLegs).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.legs).toHaveLength(9);
  });

  it('leg 1 identity: a missing brand fails the leg and the gate', () => {
    const result = assessVerificationReadiness(gateInput({ brand: null }), NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('identity');
    expect(result.legs.find((l) => l.key === 'identity')?.passed).toBe(false);
  });

  it('leg 1 identity: a missing name fails the leg and the gate', () => {
    const result = assessVerificationReadiness(gateInput({ name: null }), NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('identity');
  });

  it('leg 2 merchant-listing: manual-intake is never a merchant listing', () => {
    const result = assessVerificationReadiness(gateInput({ source: 'manual-intake' }), NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('merchant-listing');
  });

  it('leg 2 merchant-listing: an unknown source fails the leg', () => {
    const result = assessVerificationReadiness(gateInput({ source: 'unknown-feed' }), NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('merchant-listing');
  });

  it('leg 3 product-url: no URL fails the leg and the gate', () => {
    const result = assessVerificationReadiness(gateInput({ url: null }), NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('product-url');
  });

  it('leg 3 product-url: an off-host URL fails the leg and the gate', () => {
    const result = assessVerificationReadiness(
      gateInput({ url: 'https://www.amazon.com/dp/B123' }),
      NOW
    );
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('product-url');
  });

  it('leg 4 merchant-sku: a non-numeric Best Buy SKU fails the leg and the gate', () => {
    const result = assessVerificationReadiness(gateInput({ sku: 'SKU-123' }), NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('merchant-sku');
  });

  it('leg 4 merchant-sku: a missing SKU fails the leg and the gate', () => {
    const result = assessVerificationReadiness(gateInput({ sku: null }), NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('merchant-sku');
  });

  it('leg 5 current-price: a stale observation (> 7d) fails the leg and the gate', () => {
    const result = assessVerificationReadiness(
      gateInput({ priceObservedAt: STALE_OBSERVED_AT }),
      NOW
    );
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('current-price');
  });

  it('leg 5 current-price: no observation time fails the leg (never fetched)', () => {
    const result = assessVerificationReadiness(gateInput({ priceObservedAt: null }), NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('current-price');
  });

  it('leg 5 current-price: a non-positive price fails the leg', () => {
    const result = assessVerificationReadiness(gateInput({ price: 0 }), NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('current-price');
  });

  it('leg 6 currency: an unsupported code fails the leg and the gate', () => {
    const result = assessVerificationReadiness(gateInput({ currency: 'XXX' }), NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('currency');
  });

  it('leg 6 currency: a missing currency fails the leg and the gate', () => {
    const result = assessVerificationReadiness(gateInput({ currency: null }), NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('currency');
  });

  it('leg 7 verification-timestamp: no timestamp fails the leg and the gate', () => {
    const result = assessVerificationReadiness(gateInput({ verifiedAt: null }), NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('verification-timestamp');
  });

  it('leg 7 verification-timestamp: a future timestamp fails the leg and the gate', () => {
    const result = assessVerificationReadiness(
      gateInput({ verifiedAt: '2026-11-24T12:00:00.000Z' }),
      NOW
    );
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('verification-timestamp');
  });

  it('warning leg image: no image is a warning, not a blocker', () => {
    const result = assessVerificationReadiness(gateInput({ imageUrl: null }), NOW);
    expect(result.ready).toBe(true);
    expect(result.missingLegs).toEqual([]);
    expect(result.warnings).toContain('image');
  });

  it('warning leg model-or-gtin: neither a model nor a GTIN is a warning, not a blocker', () => {
    const result = assessVerificationReadiness(
      gateInput({ modelNumber: null, gtin: null }),
      NOW
    );
    expect(result.ready).toBe(true);
    expect(result.missingLegs).toEqual([]);
    expect(result.warnings).toContain('model-or-gtin');
  });

  it('warning legs: a model number alone clears the model-or-gtin warning', () => {
    const result = assessVerificationReadiness(gateInput({ gtin: null }), NOW);
    expect(result.ready).toBe(true);
    expect(result.warnings).not.toContain('model-or-gtin');
  });

  it('an uncertain match can never verify: a linked-but-never-fetched product stays unverified', () => {
    // The link step linked the SKU, but no price was ever fetched
    // — the gate input carries no observation time, so the
    // current-price leg refuses and the product stays unverified.
    const input = gateInputFromBestBuyProduct(bbProduct(), { verifiedAt: VERIFIED_AT });
    expect(input.priceObservedAt).toBeNull();
    const result = assessVerificationReadiness(input, NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('current-price');
  });
});
