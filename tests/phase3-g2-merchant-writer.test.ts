/**
 * Phase 3 (G2) — pipeline `merchant_products` writer tests.
 *
 * The writer upserts the (merchant, product) listing row from a
 * validated provider fetch. These tests pin every skip reason the
 * brief requires — missing SKU, invalid URL, invalid price,
 * currency, duplicate listing, provider errors — plus the 42703
 * stamp retry and the soft-deleted revive.
 */

import { describe, it, expect } from 'vitest';
import {
  writePipelineMerchantListing,
  type PipelineMerchantListingInput,
} from '@/services/pipeline/merchant-products-writer';

type Row = Record<string, unknown>;

function makeWriterFake(opts: {
  currencies?: Row[];
  listings?: Row[];
  products?: Row[];
  failStampOnce?: boolean;
} = {}) {
  const tables: Record<string, Row[]> = {
    currencies: opts.currencies ?? [{ id: 'cur-usd', code: 'USD' }],
    merchant_products: [...(opts.listings ?? [])],
    // Phase 2 (orphan prevention): the writer now validates
    // product existence before writing, and audits rejections
    // into audit_logs. The default catalog holds the base
    // input's product; pass products: [] to simulate a product
    // that does not exist.
    products: opts.products ?? [{ id: 'p-1' }],
    audit_logs: [],
  };
  let stampFailed = false;
  const from = (table: string) => {
    let rows = tables[table] ?? [];
    let patch: Row | null = null;
    let insertRow: Row | null = null;
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.eq = (col: string, value: unknown) => {
      rows = rows.filter((r) => r[col] === value);
      return chain;
    };
    chain.is = (col: string, value: unknown) => {
      // Phase D (B4 H4): assertProductExists filters
      // `.is('deleted_at', null)` — NULL matches a missing key,
      // mirroring PostgREST `IS NULL` on the real client.
      rows = rows.filter((r) => (value === null ? r[col] == null : r[col] === value));
      return chain;
    };
    chain.update = (p: Row) => {
      patch = p;
      return chain;
    };
    chain.insert = (r: Row) => {
      insertRow = r;
      return chain;
    };
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      const carriesStamp =
        (patch && 'price_verification_status' in patch) ||
        (insertRow && 'price_verification_status' in insertRow);
      if (opts.failStampOnce && !stampFailed && carriesStamp) {
        stampFailed = true;
        return Promise.resolve({
          data: null,
          error: { code: '42703', message: 'column does not exist' },
        }).then(resolve, reject);
      }
      if (insertRow) {
        const row = { id: `mp-${tables[table].length + 1}`, ...insertRow };
        tables[table].push(row);
        return Promise.resolve({ data: [row], error: null }).then(resolve, reject);
      }
      if (patch) {
        for (const row of rows) Object.assign(row, patch);
        return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
      }
      return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
    };
    return chain;
  };
  return { tables, from: from as never };
}

const FETCHED_AT = '2026-11-22T10:00:00.000Z';

function baseInput(over: Partial<PipelineMerchantListingInput> = {}): PipelineMerchantListingInput {
  return {
    productId: 'p-1',
    retailerId: 'm-1',
    retailerSlug: 'ebay',
    sku: '123456789',
    url: 'https://www.ebay.com/itm/123456789',
    price: 999,
    currency: 'USD',
    availability: 'in_stock',
    fetchedAt: FETCHED_AT,
    ...over,
  };
}

describe('Phase 3 (G2) — writePipelineMerchantListing', () => {
  it('inserts a fresh listing UNVERIFIED — only the gate confers verified (H5)', async () => {
    // Phase 4 (security, H5): the writer used to stamp the row
    // 'verified' itself, so a gate-refused product displayed as
    // verified (the public read path surfaces the row's status).
    // The row now records provenance only; markProductVerified
    // re-stamps it after the gate passes.
    const fake = makeWriterFake();
    const r = await writePipelineMerchantListing(fake as never, baseInput());
    expect(r.outcome).toBe('inserted');
    expect(fake.tables.merchant_products).toHaveLength(1);
    const row = fake.tables.merchant_products[0];
    expect(row).toMatchObject({
      product_id: 'p-1',
      merchant_id: 'm-1',
      merchant_sku: '123456789',
      price: 999,
      currency_id: 'cur-usd',
      url: 'https://www.ebay.com/itm/123456789',
      price_verification_status: 'unverified',
      price_source: 'merchant-feed',
      price_verified_at: null,
      updated_at: FETCHED_AT,
      last_synced_at: FETCHED_AT,
      in_stock: true,
    });
  });

  it('updates the existing row for the pair instead of inserting a duplicate', async () => {
    const fake = makeWriterFake({
      listings: [
        {
          id: 'mp-1',
          product_id: 'p-1',
          merchant_id: 'm-1',
          merchant_sku: '123456789',
          price: 899,
          currency_id: 'cur-usd',
          url: 'https://www.ebay.com/itm/123456789',
          updated_at: '2026-11-02T00:00:00.000Z',
          deleted_at: null,
        },
      ],
    });
    const r = await writePipelineMerchantListing(fake as never, baseInput({ price: 949 }));
    expect(r.outcome).toBe('updated');
    expect(r.merchantProductId).toBe('mp-1');
    expect(fake.tables.merchant_products).toHaveLength(1);
    expect(fake.tables.merchant_products[0].price).toBe(949);
    expect(fake.tables.merchant_products[0].updated_at).toBe(FETCHED_AT);
  });

  it('revives a soft-deleted row for the pair instead of violating UNIQUE', async () => {
    const fake = makeWriterFake({
      listings: [
        {
          id: 'mp-1',
          product_id: 'p-1',
          merchant_id: 'm-1',
          price: 899,
          deleted_at: '2026-11-10T00:00:00.000Z',
        },
      ],
    });
    const r = await writePipelineMerchantListing(fake as never, baseInput());
    expect(r.outcome).toBe('updated');
    expect(fake.tables.merchant_products).toHaveLength(1);
    expect(fake.tables.merchant_products[0].deleted_at).toBeNull();
  });

  it('skips a missing SKU and writes nothing', async () => {
    const fake = makeWriterFake();
    const r = await writePipelineMerchantListing(fake as never, baseInput({ sku: null }));
    expect(r.outcome).toBe('skipped');
    expect(r.reason).toMatch(/invalid-sku/);
    expect(fake.tables.merchant_products).toHaveLength(0);
  });

  it('skips a search-page URL and writes nothing', async () => {
    const fake = makeWriterFake();
    const r = await writePipelineMerchantListing(
      fake as never,
      baseInput({ url: 'https://www.ebay.com/sch/i.html?_nkw=macbook' })
    );
    expect(r.outcome).toBe('skipped');
    expect(r.reason).toMatch(/invalid-url/);
    expect(fake.tables.merchant_products).toHaveLength(0);
  });

  it('skips a missing URL and writes nothing', async () => {
    const fake = makeWriterFake();
    const r = await writePipelineMerchantListing(fake as never, baseInput({ url: null }));
    expect(r.outcome).toBe('skipped');
    expect(r.reason).toMatch(/invalid-url/);
    expect(fake.tables.merchant_products).toHaveLength(0);
  });

  it.each([0, -5, Number.NaN])('skips an invalid price (%s) and writes nothing', async (price) => {
    const fake = makeWriterFake();
    const r = await writePipelineMerchantListing(fake as never, baseInput({ price }));
    expect(r.outcome).toBe('skipped');
    expect(r.reason).toMatch(/invalid-price/);
    expect(fake.tables.merchant_products).toHaveLength(0);
  });

  it('skips an unsupported currency code and writes nothing', async () => {
    const fake = makeWriterFake();
    const r = await writePipelineMerchantListing(fake as never, baseInput({ currency: 'XXX' }));
    expect(r.outcome).toBe('skipped');
    expect(r.reason).toMatch(/unknown-currency/);
    expect(fake.tables.merchant_products).toHaveLength(0);
  });

  it('skips a valid currency code the currencies table does not know (never assumes USD)', async () => {
    const fake = makeWriterFake();
    const r = await writePipelineMerchantListing(fake as never, baseInput({ currency: 'EUR' }));
    expect(r.outcome).toBe('skipped');
    expect(r.reason).toMatch(/unknown-currency/);
    expect(fake.tables.merchant_products).toHaveLength(0);
  });

  it('skips a null currency — the processor passes the raw provider currency, never an assumed USD (H3)', async () => {
    // Phase 4 (security, H3): the processor used to substitute
    // 'USD' for a missing provider currency before calling the
    // writer, so this skip could never fire. It now passes the
    // raw (null) currency and the writer skips it.
    const fake = makeWriterFake();
    const r = await writePipelineMerchantListing(fake as never, baseInput({ currency: null }));
    expect(r.outcome).toBe('skipped');
    expect(r.reason).toMatch(/unknown-currency/);
    expect(fake.tables.merchant_products).toHaveLength(0);
  });

  it('skips on a provider error and writes nothing', async () => {
    const fake = makeWriterFake();
    const r = await writePipelineMerchantListing(
      fake as never,
      baseInput({ fetchError: 'Provider fetch failed: timeout' })
    );
    expect(r.outcome).toBe('skipped');
    expect(r.reason).toMatch(/provider-error/);
    expect(fake.tables.merchant_products).toHaveLength(0);
  });

  it('skips an unparseable fetch time and writes nothing', async () => {
    const fake = makeWriterFake();
    const r = await writePipelineMerchantListing(
      fake as never,
      baseInput({ fetchedAt: 'not-a-date' })
    );
    expect(r.outcome).toBe('skipped');
    expect(r.reason).toMatch(/invalid-fetch-time/);
    expect(fake.tables.merchant_products).toHaveLength(0);
  });

  it('retries without the stamp columns on 42703 (migration 045 unapplied)', async () => {
    const fake = makeWriterFake({ failStampOnce: true });
    const r = await writePipelineMerchantListing(fake as never, baseInput());
    expect(r.outcome).toBe('inserted');
    const row = fake.tables.merchant_products[0];
    expect(row.price).toBe(999);
    expect(row.price_verification_status).toBeUndefined();
    expect(row.price_verified_at).toBeUndefined();
  });

  it('marks an out-of-stock listing in_stock false', async () => {
    const fake = makeWriterFake();
    const r = await writePipelineMerchantListing(
      fake as never,
      baseInput({ availability: 'out_of_stock' })
    );
    expect(r.outcome).toBe('inserted');
    expect(fake.tables.merchant_products[0].in_stock).toBe(false);
    expect(fake.tables.merchant_products[0].availability).toBe('out_of_stock');
  });

  it('REJECTS (not skips) a listing for a product that does not exist, and audits the rejection', async () => {
    // Phase 2 (orphan prevention): the writer used to perform no
    // product check at all. A missing product now fails loudly —
    // outcome 'rejected', nothing written, one audit_logs row.
    const fake = makeWriterFake({ products: [] });
    const r = await writePipelineMerchantListing(fake as never, baseInput());
    expect(r.outcome).toBe('rejected');
    expect(r.reason).toMatch(/unknown-product/);
    expect(fake.tables.merchant_products).toHaveLength(0);
    expect(fake.tables.audit_logs).toHaveLength(1);
    expect(fake.tables.audit_logs[0]).toMatchObject({
      action: 'merchant_listing.rejected_orphan',
      resource: 'merchant_products',
      resource_id: 'p-1',
    });
    expect(String((fake.tables.audit_logs[0].metadata as Record<string, unknown>).source)).toBe(
      'merchant-feed'
    );
  });

  it('REJECTS a listing for a soft-deleted product (B4 H4 — deleted_at counts as not-exists)', async () => {
    // assertProductExists filters `.is('deleted_at', null)`, so a
    // soft-deleted product fails the existence check exactly like
    // a missing one: outcome 'rejected', nothing written, audited.
    const fake = makeWriterFake({
      products: [{ id: 'p-1', deleted_at: '2026-11-24T00:00:00.000Z' }],
    });
    const r = await writePipelineMerchantListing(fake as never, baseInput());
    expect(r.outcome).toBe('rejected');
    expect(r.reason).toMatch(/unknown-product/);
    expect(fake.tables.merchant_products).toHaveLength(0);
    expect(fake.tables.audit_logs).toHaveLength(1);
  });

  it('writes no audit row when the product exists', async () => {
    const fake = makeWriterFake();
    const r = await writePipelineMerchantListing(fake as never, baseInput());
    expect(r.outcome).toBe('inserted');
    expect(fake.tables.audit_logs).toHaveLength(0);
  });
});
