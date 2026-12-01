/**
 * Phase 3 — verification gate on the `markProductVerified` write
 * path.
 *
 * Before Phase 3 the stamp needed only a parseable time and a
 * non-manual source. Now the 9-point gate runs inside the write
 * path: the stamp is written only when every required leg passes
 * against the live rows. A refusal names the missing legs and
 * writes nothing — fail-closed. The happy path (gate passes →
 * stamp) is covered by tests/final100-verification-spine.test.ts;
 * this file pins the refusals.
 */

import { describe, it, expect } from 'vitest';
import { markProductVerified } from '@/services/price-verification';

type FakeRow = Record<string, unknown>;

function gateFakeClient(opts: {
  updateError?: { code?: string; message?: string } | null;
  rowsByTable?: Record<string, FakeRow[]>;
} = {}) {
  const updates: Array<{ table: string; patch: FakeRow; filters: Array<{ op: string; column: string; value: unknown }> }> = [];
  const client = {
    updates,
    from(table: string) {
      const chain: Record<string, unknown> = {};
      let patch: FakeRow = {};
      const filters: Array<{ op: string; column: string; value: unknown }> = [];
      chain.update = (p: FakeRow) => {
        patch = p;
        return chain;
      };
      chain.eq = (column: string, value: unknown) => {
        filters.push({ op: 'eq', column, value });
        return chain;
      };
      chain.is = (column: string, value: unknown) => {
        filters.push({ op: 'is', column, value });
        return chain;
      };
      chain.lt = (column: string, value: unknown) => {
        filters.push({ op: 'lt', column, value });
        return chain;
      };
      chain.select = () => chain;
      chain.then = (
        onFulfilled: (v: { data: FakeRow[] | null; error: unknown }) => unknown,
        onRejected?: (e: unknown) => unknown
      ) => {
        if (Object.keys(patch).length > 0) {
          updates.push({ table, patch, filters });
        }
        const err = opts.updateError ?? null;
        const data = err
          ? null
          : ((opts.rowsByTable?.[table] ?? [{ id: 'p-1' }]) as FakeRow[]).filter((row) => {
              for (const f of filters) {
                const v = row[f.column];
                if (f.op === 'eq' && v !== f.value) return false;
                if (f.op === 'is' && v !== f.value) return false;
                if (f.op === 'lt' && !(typeof v === 'string' && v < String(f.value)))
                  return false;
              }
              return true;
            });
        return Promise.resolve({ data, error: err }).then(onFulfilled as never, onRejected as never);
      };
      return chain;
    },
  };
  return client;
}

function gateRows(over: {
  product?: FakeRow;
  listing?: FakeRow;
  merchant?: FakeRow;
  currency?: FakeRow;
} = {}) {
  const now = new Date().toISOString();
  return {
    products: [
      {
        id: 'p-1',
        name: 'MacBook Air 13',
        brand: 'Apple',
        gtin: '719192194052',
        model_number: 'MBA13-2024',
        image_url: 'https://example.com/macbook.jpg',
        ...(over.product ?? {}),
      },
    ],
    merchant_products: [
      {
        product_id: 'p-1',
        merchant_id: 'm-1',
        merchant_sku: '123456789',
        price: 999,
        currency_id: 'c-1',
        url: 'https://www.ebay.com/itm/123456789',
        updated_at: now,
        // Phase 4 (security, H1/H2): the gate reads the last
        // FETCH time and the row's own recorded price source.
        last_synced_at: now,
        price_source: 'ebay-browse-api',
        deleted_at: null,
        ...(over.listing ?? {}),
      },
    ],
    merchants: [{ id: 'm-1', slug: 'ebay', ...(over.merchant ?? {}) }],
    currencies: [{ id: 'c-1', code: 'USD', ...(over.currency ?? {}) }],
  };
}

const EVIDENCE = {
  source: 'ebay-browse-api' as const,
  verifiedAt: new Date().toISOString(),
};

describe('Phase 3 — markProductVerified gate refusals', () => {
  it('refuses when no merchant listing row exists', async () => {
    const rows = gateRows();
    rows.merchant_products = [];
    const client = gateFakeClient({ rowsByTable: rows });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(false);
    expect(r.error).toMatch(/no merchant listing/);
    expect(client.updates).toHaveLength(0);
  });

  it('refuses when the product row is missing', async () => {
    const rows = gateRows();
    rows.products = [];
    const client = gateFakeClient({ rowsByTable: rows });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(false);
    expect(r.error).toMatch(/product not found/);
    expect(client.updates).toHaveLength(0);
  });

  it('refuses a stale price observation (current-price leg)', async () => {
    const twentyDaysAgo = new Date(Date.now() - 20 * 86_400_000).toISOString();
    // Phase 4 (security, H1): staleness is the last FETCH time,
    // not the last write — override last_synced_at, not updated_at.
    const rows = gateRows({ listing: { last_synced_at: twentyDaysAgo } });
    const client = gateFakeClient({ rowsByTable: rows });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(false);
    expect(r.error).toMatch(/current-price/);
    expect(client.updates).toHaveLength(0);
  });

  it('refuses when the row was touched recently but never re-fetched (H1)', async () => {
    // The H1 misfire: updated_at = now (a row touch rewrote it
    // via the trigger) but last_synced_at = 30 days ago. The gate
    // must read the fetch time, so this refuses.
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const rows = gateRows({ listing: { last_synced_at: thirtyDaysAgo } });
    const client = gateFakeClient({ rowsByTable: rows });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(false);
    expect(r.error).toMatch(/current-price/);
    expect(client.updates).toHaveLength(0);
  });

  it('refuses when the listing price source disagrees with the refresh source (H2)', async () => {
    // A manual-intake row must never pass under a caller-asserted
    // 'ebay-browse-api' — the gate reads the row's own source.
    const rows = gateRows({ listing: { price_source: 'manual-intake' } });
    const client = gateFakeClient({ rowsByTable: rows });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(false);
    expect(r.error).toMatch(/disagrees/);
    expect(client.updates).toHaveLength(0);
  });

  it('refuses when the listing has no recorded price source (H2)', async () => {
    const rows = gateRows({ listing: { price_source: null } });
    const client = gateFakeClient({ rowsByTable: rows });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(false);
    expect(r.error).toMatch(/no recorded price source/);
    expect(client.updates).toHaveLength(0);
  });

  it('stamps BOTH the products rollup and the validated listing row when the gate passes (H5)', async () => {
    // Phase 4 (security, H5): only the gate confers 'verified',
    // and it confers it on the row as well as the rollup — the
    // public read path surfaces the row's status, so the two must
    // agree.
    const client = gateFakeClient({ rowsByTable: gateRows() });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(true);
    expect(client.updates).toHaveLength(2);
    expect(client.updates[0]).toMatchObject({
      table: 'products',
      patch: { price_verification_status: 'verified' },
    });
    expect(client.updates[1]).toMatchObject({
      table: 'merchant_products',
      patch: { price_verification_status: 'verified' },
    });
    expect(client.updates[1].filters).toContainEqual({
      op: 'eq',
      column: 'product_id',
      value: 'p-1',
    });
    expect(client.updates[1].filters).toContainEqual({
      op: 'eq',
      column: 'merchant_id',
      value: 'm-1',
    });
    expect(client.updates[1].patch.price_verified_at).toBe(
      client.updates[0].patch.price_verified_at
    );
  });

  it('never re-stamps the listing row when the gate refuses (H5)', async () => {
    // A refused product must not keep a 'verified' row: the
    // writer writes 'unverified' and only a passing gate flips
    // it — so a refusal writes nothing anywhere.
    const rows = gateRows({ listing: { price_source: 'manual-intake' } });
    const client = gateFakeClient({ rowsByTable: rows });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(false);
    expect(client.updates).toHaveLength(0);
  });

  it('refuses a search-page URL (product-url leg)', async () => {
    const rows = gateRows({
      listing: { url: 'https://www.ebay.com/sch/i.html?_nkw=macbook' },
    });
    const client = gateFakeClient({ rowsByTable: rows });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(false);
    expect(r.error).toMatch(/product-url/);
    expect(client.updates).toHaveLength(0);
  });

  it('refuses an unsupported currency (currency leg)', async () => {
    const rows = gateRows({ currency: { code: 'XXX' } });
    const client = gateFakeClient({ rowsByTable: rows });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(false);
    expect(r.error).toMatch(/currency/);
    expect(client.updates).toHaveLength(0);
  });

  it('refuses a missing merchant SKU (merchant-sku leg)', async () => {
    const rows = gateRows({ listing: { merchant_sku: null } });
    const client = gateFakeClient({ rowsByTable: rows });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(false);
    expect(r.error).toMatch(/merchant-sku/);
    expect(client.updates).toHaveLength(0);
  });

  it('refuses a non-positive price (current-price leg)', async () => {
    const rows = gateRows({ listing: { price: 0 } });
    const client = gateFakeClient({ rowsByTable: rows });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(false);
    expect(r.error).toMatch(/current-price/);
    expect(client.updates).toHaveLength(0);
  });

  it('a 42703 on a gate read reports columnsMissing, never a stamp', async () => {
    const client = gateFakeClient({
      updateError: { code: '42703', message: 'column does not exist' },
      rowsByTable: gateRows(),
    });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(false);
    expect(r.columnsMissing).toBe(true);
    expect(r.error).toBeUndefined();
    expect(client.updates).toHaveLength(0);
  });

  it('stamps when every required leg passes (gate happy path)', async () => {
    const client = gateFakeClient({ rowsByTable: gateRows() });
    const r = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(r.updated).toBe(true);
    // Phase 4 (security, H5): two writes — the products rollup
    // and the validated listing row (asserted in detail by the
    // H5 test above).
    expect(client.updates).toHaveLength(2);
    expect(client.updates[0]).toMatchObject({
      table: 'products',
      patch: { price_verification_status: 'verified' },
    });
    expect(client.updates[1]).toMatchObject({
      table: 'merchant_products',
      patch: { price_verification_status: 'verified' },
    });
  });
});
