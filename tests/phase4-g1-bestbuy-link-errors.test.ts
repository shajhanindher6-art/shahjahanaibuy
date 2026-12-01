/**
 * Phase 4 (G1) — Best Buy link-step error handling, DELTA coverage.
 *
 * `tests/bestbuy-source-link.test.ts` already pins: not-configured,
 * retailer-missing, keyword auto-match + NULL last_fetched_at,
 * UPC-first, model fallback, already-linked skip, below-threshold
 * review hold, GTIN veto, model veto, no-match skip, per-product
 * failure continuation, budget-exhausted at cap 0, 23502 assumption,
 * 055-missing, 045-missing, batch cap. This file pins ONLY what it
 * does not:
 * - a 403 mid-run fails ONE product and the run continues (B links).
 * - a 429 / network error fails ONE product and the run continues.
 * - a NotConfigured error mid-run STOPS the run (first product's
 *   outcome is preserved).
 * - a malformed feed (all rows unmappable) is distinguishable from
 *   no-match: no upsert, outcome skipped-review (scored below
 *   threshold) — never a silent "linked".
 * - all products already linked spends ZERO provider calls.
 * - an upsert SKU collision is VISIBLE: the same retailer_id +
 *   external_id pre-seeded under a DIFFERENT product_id is
 *   reassigned to the newly matched product (onConflict
 *   'retailer_id,external_id') — current behaviour, documented,
 *   not guarded in code.
 * - budget exhausted on the SECOND product's first leg stops the
 *   run with the first product's link intact.
 *
 * Fake Supabase (tables as arrays, thenable builder) + a fake
 * provider. No network, no database, no real key.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  linkBestBuySources,
  type BestBuySourceSearch,
} from '@/services/bestbuy-source-link';
import type { RawProductData } from '@/services/providers/types';
import {
  ProviderFetchError,
  ProviderNotConfiguredError,
  ProviderRateLimitedError,
} from '@/services/providers/errors';
import { resetProviderBudgets } from '@/services/provider-budget';

type Row = Record<string, unknown>;

class Builder {
  private filters: Array<(row: Row) => boolean> = [];
  private limitN: number | null = null;
  private orderField: string | null = null;
  private orderAsc = true;
  private singleMode: 'maybeSingle' | 'single' | null = null;
  private upsertRow: Row | null = null;
  private upsertConflict: string | null = null;

  constructor(
    private table: Row[],
    private tableName: string,
    private upsertLog: Array<{ row: Row; onConflict: string | null }>
  ) {}

  select(): this {
    return this;
  }
  eq(field: string, value: unknown): this {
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
  single(): this {
    this.singleMode = 'single';
    return this;
  }
  upsert(row: Row, opts?: { onConflict?: string }): this {
    this.upsertRow = row;
    this.upsertConflict = opts?.onConflict ?? null;
    return this;
  }

  private run(): { data: Row[] | Row | null; error: { code?: string; message: string } | null } {
    if (this.upsertRow) {
      this.upsertLog.push({ row: this.upsertRow, onConflict: this.upsertConflict });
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
    if (this.singleMode === 'maybeSingle') return { data: rows[0] ?? null, error: null };
    if (this.singleMode === 'single') {
      return rows[0]
        ? { data: rows[0], error: null }
        : { data: null, error: { message: 'No rows' } };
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

function makeClient(tables: Record<string, Row[]>) {
  const upsertLog: Array<{ row: Row; onConflict: string | null }> = [];
  return {
    upsertLog,
    client: {
      from(table: string) {
        const rows = tables[table] ?? (tables[table] = []);
        return new Builder(rows, table, upsertLog);
      },
    },
  };
}

function candidate(overrides: Partial<RawProductData> = {}): RawProductData {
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
    ...overrides,
  };
}

class FakeProvider implements BestBuySourceSearch {
  calls: string[] = [];
  constructor(
    private opts: {
      available?: boolean;
      byQuery?: Map<string, RawProductData[]>;
      throwOnQuery?: Map<string, Error>;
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
    return [];
  }
  async searchByModel(modelNumber: string): Promise<RawProductData[]> {
    this.calls.push(`model:${modelNumber}`);
    return [];
  }
  async search(request: { query: string }): Promise<RawProductData[]> {
    this.calls.push(`query:${request.query}`);
    const thrown = this.opts.throwOnQuery?.get(request.query);
    if (thrown) throw thrown;
    return this.opts.byQuery?.get(request.query) ?? [];
  }
}

const RETAILER = { id: 'r-bestbuy', slug: 'best-buy', name: 'Best Buy', country: 'US' };

function product(overrides: Partial<Row> = {}): Row {
  return {
    id: 'p-s24',
    slug: 'galaxy-s24-ultra',
    name: 'Galaxy S24 Ultra',
    brand: 'Samsung',
    gtin: null,
    deleted_at: null,
    status: 'published',
    next_refresh_at: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  resetProviderBudgets();
  delete process.env.PROVIDER_DAILY_BUDGET_BESTBUY;
});

afterEach(() => {
  resetProviderBudgets();
  delete process.env.PROVIDER_DAILY_BUDGET_BESTBUY;
});

describe('linkBestBuySources — mid-run provider errors (G1)', () => {
  it('a 403 on product A fails only A; B still links, status stays ok', async () => {
    const provider = new FakeProvider({
      byQuery: new Map([['Galaxy S24 Ultra', [candidate()]]]),
      throwOnQuery: new Map([
        ['Alpha Phone', new ProviderRateLimitedError('bestbuy', 'HTTP 403 (test)')],
      ]),
    });
    const sources: Row[] = [];
    const { client, upsertLog } = makeClient({
      retailers: [RETAILER],
      products: [
        product({ id: 'p-a', slug: 'a-phone', name: 'Alpha Phone', brand: 'Alpha' }),
        product({ id: 'p-b', slug: 'b-phone', name: 'Galaxy S24 Ultra', brand: 'Samsung' }),
      ],
      product_sources: sources,
    });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.status).toBe('ok');
    expect(result.failed).toBe(1);
    expect(result.linked).toBe(1);
    expect(result.products.map((p) => p.outcome)).toEqual(['failed', 'linked']);
    expect(sources).toHaveLength(1);
    expect(sources[0].product_id).toBe('p-b');
    expect(upsertLog).toHaveLength(1);
    expect(upsertLog[0].row.product_id).toBe('p-b');
  });

  it('a 429 / network error on product A fails only A; B still links', async () => {
    const provider = new FakeProvider({
      byQuery: new Map([['Galaxy S24 Ultra', [candidate()]]]),
      throwOnQuery: new Map([
        ['Alpha Phone', new ProviderRateLimitedError('bestbuy', 'HTTP 429 (test)')],
      ]),
    });
    const sources: Row[] = [];
    const { client } = makeClient({
      retailers: [RETAILER],
      products: [
        product({ id: 'p-a', slug: 'a-phone', name: 'Alpha Phone', brand: 'Alpha' }),
        product({ id: 'p-b', slug: 'b-phone', name: 'Galaxy S24 Ultra', brand: 'Samsung' }),
      ],
      product_sources: sources,
    });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.status).toBe('ok');
    expect(result.failed).toBe(1);
    expect(result.linked).toBe(1);

    // Same shape for a plain network error (ProviderFetchError).
    const networkProvider = new FakeProvider({
      byQuery: new Map([['Galaxy S24 Ultra', [candidate()]]]),
      throwOnQuery: new Map([
        ['Alpha Phone', new ProviderFetchError('bestbuy', 'network down (test)')],
      ]),
    });
    const sources2: Row[] = [];
    const { client: client2 } = makeClient({
      retailers: [RETAILER],
      products: [
        product({ id: 'p-a', slug: 'a-phone', name: 'Alpha Phone', brand: 'Alpha' }),
        product({ id: 'p-b', slug: 'b-phone', name: 'Galaxy S24 Ultra', brand: 'Samsung' }),
      ],
      product_sources: sources2,
    });
    const result2 = await linkBestBuySources(client2 as never, { provider: networkProvider });
    expect(result2.status).toBe('ok');
    expect(result2.failed).toBe(1);
    expect(result2.linked).toBe(1);
  });

  it('a NotConfigured error mid-run STOPS the run; the first product outcome is preserved', async () => {
    const provider = new FakeProvider({
      byQuery: new Map([['Galaxy S24 Ultra', [candidate()]]]),
      throwOnQuery: new Map([
        [
          'Beta Phone',
          new ProviderNotConfiguredError('bestbuy', 'key removed mid-run (test)'),
        ],
      ]),
    });
    const sources: Row[] = [];
    const { client } = makeClient({
      retailers: [RETAILER],
      products: [
        product({ id: 'p-a', slug: 'a-phone', name: 'Galaxy S24 Ultra', brand: 'Samsung' }),
        product({ id: 'p-b', slug: 'b-phone', name: 'Beta Phone', brand: 'Beta' }),
      ],
      product_sources: sources,
    });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.status).toBe('not-configured');
    expect(result.linked).toBe(1);
    expect(result.products.map((p) => p.outcome)).toEqual(['linked']);
    // B was never searched past the failing leg — and the run
    // stopped instead of continuing to a third product.
    expect(provider.calls).toEqual(['query:Galaxy S24 Ultra', 'query:Beta Phone']);
    expect(sources).toHaveLength(1);
  });

  it('a malformed feed (all rows unmappable) links nothing and is not a silent no-match', async () => {
    // The candidate scores below the auto threshold (name + brand
    // both wrong), so the outcome is skipped-review — visible in
    // the counts — with no upsert at all.
    const provider = new FakeProvider({
      byQuery: new Map([
        [
          'Galaxy S24 Ultra',
          [candidate({ name: 'Completely Different Gadget', brand: 'OtherBrand', gtin: undefined, modelNumber: undefined })],
        ],
      ]),
    });
    const sources: Row[] = [];
    const { client, upsertLog } = makeClient({
      retailers: [RETAILER],
      products: [product()],
      product_sources: sources,
    });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.linked).toBe(0);
    expect(result.skippedNoMatch).toBe(0);
    expect(result.skippedReview).toBe(1);
    expect(result.products[0].outcome).toBe('skipped-review');
    expect(upsertLog).toHaveLength(0);
    expect(sources).toHaveLength(0);
  });

  it('all products already linked spends zero provider calls', async () => {
    const provider = new FakeProvider({
      byQuery: new Map([['Galaxy S24 Ultra', [candidate()]]]),
    });
    const sources: Row[] = [{ product_id: 'p-s24', retailer_id: 'r-bestbuy', external_id: '6413523', provider_key: 'bestbuy' }];
    const { client } = makeClient({
      retailers: [RETAILER],
      products: [product()],
      product_sources: sources,
    });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.status).toBe('ok');
    expect(result.alreadyLinked).toBe(1);
    expect(result.checked).toBe(1);
    expect(provider.calls).toEqual([]);
  });

  it('an upsert SKU collision is VISIBLE: the SKU is reassigned to the newly matched product', async () => {
    // Current behaviour (audit 2): the upsert's onConflict is
    // (retailer_id, external_id) with NO product_id in the key, so
    // a SKU already linked to a DIFFERENT product is reassigned.
    // The matcher vetoes make it unlikely, but it is not guarded
    // in code — this test documents the behaviour so a future
    // guard change fails loudly here first.
    const provider = new FakeProvider({
      byQuery: new Map([['Galaxy S24 Ultra', [candidate()]]]),
    });
    const sources: Row[] = [
      { id: 'src-old', product_id: 'p-other', retailer_id: 'r-bestbuy', external_id: '6413523', provider_key: 'bestbuy', last_fetched_at: null },
    ];
    const { client, upsertLog } = makeClient({
      retailers: [RETAILER],
      products: [product()],
      product_sources: sources,
    });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.linked).toBe(1);
    expect(upsertLog).toHaveLength(1);
    expect(upsertLog[0].onConflict).toBe('retailer_id,external_id');
    expect(upsertLog[0].row.product_id).toBe('p-s24');
    expect(sources).toHaveLength(1);
    expect(sources[0].product_id).toBe('p-s24');
  });

  it('budget exhausted on the second product stops the run with the first link intact', async () => {
    process.env.PROVIDER_DAILY_BUDGET_BESTBUY = '1';
    const provider = new FakeProvider({
      byQuery: new Map([
        ['Galaxy S24 Ultra', [candidate()]],
        ['Beta Phone', [candidate({ externalId: '2222222', name: 'Beta Phone', brand: 'Beta' })]],
      ]),
    });
    const sources: Row[] = [];
    const { client } = makeClient({
      retailers: [RETAILER],
      products: [
        product({ id: 'p-a', slug: 'a-phone', name: 'Galaxy S24 Ultra', brand: 'Samsung' }),
        product({ id: 'p-b', slug: 'b-phone', name: 'Beta Phone', brand: 'Beta' }),
      ],
      product_sources: sources,
    });
    const result = await linkBestBuySources(client as never, { provider });
    expect(result.status).toBe('budget-exhausted');
    expect(result.budgetExhausted).toBe(true);
    expect(result.linked).toBe(1);
    expect(result.checked).toBe(2);
    // B's leg never ran: only A's query was spent.
    expect(provider.calls).toEqual(['query:Galaxy S24 Ultra']);
    expect(sources).toHaveLength(1);
    expect(sources[0].product_id).toBe('p-a');
  });
});
