/**
 * Phase 5, WS1 (C1) — test (10): a gate failure never produces
 * a verified status.
 *
 * The approve boundary inserts rows UNVERIFIED and only
 * `markProductVerified` may confer `verified` — after the
 * 9-point gate passes on the live rows. These tests pin the
 * refusal side at the gate itself: when a required leg fails,
 * NEITHER the products rollup NOR the merchant listing row is
 * stamped (zero updates of any kind), so a failed verification
 * leaves product + listing unverified. The happy-path pin proves
 * the same write path stamps BOTH rows when the gate passes.
 *
 * Fake client shape mirrors tests/phase3-gate-wiring.test.ts
 * (chainable builder, recorded updates).
 */

import { describe, it, expect } from 'vitest';
import { markProductVerified } from '@/services/price-verification';

type FakeRow = Record<string, unknown>;

function gateFakeClient(opts: {
  rowsByTable?: Record<string, FakeRow[]>;
} = {}) {
  const updates: Array<{
    table: string;
    patch: FakeRow;
    filters: Array<{ op: string; column: string; value: unknown }>;
  }> = [];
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
        const data = ((opts.rowsByTable?.[table] ?? [{ id: 'p-1' }]) as FakeRow[]).filter(
          (row) => {
            for (const f of filters) {
              const v = row[f.column];
              if (f.op === 'eq' && v !== f.value) return false;
              if (f.op === 'is' && v !== f.value) return false;
              if (f.op === 'lt' && !(typeof v === 'string' && v < String(f.value)))
                return false;
            }
            return true;
          }
        );
        return Promise.resolve({ data, error: null }).then(
          onFulfilled as never,
          onRejected as never
        );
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

describe('Phase 5 WS1 — (10) gate failure never produces verified status', () => {
  it('a stale observation + wrong-host URL refuses and writes NOTHING to either row', async () => {
    const twentyDaysAgo = new Date(Date.now() - 20 * 86_400_000).toISOString();
    const rows = gateRows({
      listing: {
        last_synced_at: twentyDaysAgo,
        url: 'https://evil.example.com/itm/123456789',
      },
    });
    const client = gateFakeClient({ rowsByTable: rows });
    const result = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(result.updated).toBe(false);
    expect(result.columnsMissing).toBe(false);
    expect(result.error).toMatch(/current-price|product-url/);
    // No verified stamp anywhere: zero updates to the products
    // rollup AND zero updates to the listing row.
    expect(client.updates).toHaveLength(0);
    expect(
      client.updates.filter((u) => u.patch.price_verification_status === 'verified')
    ).toHaveLength(0);
  });

  it('a listing with no stored URL refuses — this is why approve must store itemWebUrl', async () => {
    const rows = gateRows({ listing: { url: null } });
    const client = gateFakeClient({ rowsByTable: rows });
    const result = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(result.updated).toBe(false);
    expect(result.error).toMatch(/product-url/);
    expect(client.updates).toHaveLength(0);
  });

  it('a listing whose price source is manual-intake refuses — a typed price never passes as merchant evidence', async () => {
    const rows = gateRows({ listing: { price_source: 'manual-intake' } });
    const client = gateFakeClient({ rowsByTable: rows });
    const result = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(result.updated).toBe(false);
    expect(result.error).toMatch(/disagrees/);
    expect(client.updates).toHaveLength(0);
  });

  it('when the gate passes, BOTH the products rollup and the listing row are stamped verified', async () => {
    const client = gateFakeClient({ rowsByTable: gateRows() });
    const result = await markProductVerified(client as never, 'p-1', EVIDENCE);
    expect(result.updated).toBe(true);
    expect(client.updates).toHaveLength(2);
    expect(client.updates[0]).toMatchObject({
      table: 'products',
      patch: { price_verification_status: 'verified' },
    });
    expect(client.updates[1]).toMatchObject({
      table: 'merchant_products',
      patch: { price_verification_status: 'verified' },
    });
    expect(client.updates[1]?.patch.price_verified_at).toBe(
      client.updates[0]?.patch.price_verified_at
    );
  });
});
