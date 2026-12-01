/**
 * Phase 2 (2026-11-24) — merchant-product referential integrity.
 *
 * The live `merchant_products.product_id` FK is missing, so the
 * application layer is the guard until the FK is restored:
 *  - deleteAdminProduct soft-deletes the product's listings in
 *    the same operation (same deleted_at), and the listings of a
 *    soft-deleted product are excluded from product-keyed readers;
 *  - product-existence validation + loud rejection + audit row
 *    (shared helpers in services/merchant-integrity.ts);
 *  - the read-only orphan detector (checkMerchantIntegrity);
 *  - duplicate (merchant_id, product_id) prevention: the UNIQUE
 *    constraint in migration 005 plus the writers' upsert.
 *
 * Pure-service tests against the shared filter-faithful fake
 * (tests/helpers/fake-supabase.ts): no DB, no network.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFakeSupabaseClient } from '@/tests/helpers/fake-supabase';
import { deleteAdminProduct } from '@/services/admin-products';
import { getLowestMerchantPrices } from '@/services/products';
import {
  assertProductExists,
  checkMerchantIntegrity,
  logRejectedOrphanListing,
  MERCHANT_INTEGRITY_FK_CHECK_SQL,
  REJECTED_ORPHAN_AUDIT_ACTION,
} from '@/services/merchant-integrity';
import {
  writePipelineMerchantListing,
  type PipelineMerchantListingInput,
} from '@/services/pipeline/merchant-products-writer';
import { getRealListingCoverage } from '@/services/merchant-listing-match';

type Row = Record<string, unknown>;

function catalogClient() {
  return createFakeSupabaseClient({
    products: [
      { id: 'p-1', slug: 'macbook-air-13', deleted_at: null },
      { id: 'p-2', slug: 'galaxy-s24-ultra', deleted_at: null },
    ],
    merchant_products: [
      { id: 'mp-1', product_id: 'p-1', merchant_id: 'm-amazon', price: 999, in_stock: true, deleted_at: null },
      { id: 'mp-2', product_id: 'p-1', merchant_id: 'm-bestbuy', price: 1019, in_stock: true, deleted_at: null },
      { id: 'mp-3', product_id: 'p-2', merchant_id: 'm-amazon', price: 1199, in_stock: true, deleted_at: null },
    ],
    currencies: [{ id: 'cur-usd', code: 'USD' }],
    audit_logs: [],
    // Task 12 (F6): the admin gate re-reads the caller's role from
    // 'profiles' on every admin service call — seed the admin row
    // so assertAdminServiceAccess passes for 'admin-1'.
    profiles: [
      { id: 'admin-1', role_id: 'role-admin', roles: { name: 'admin', permissions: ['*'] } },
    ],
  });
}

describe('deleteAdminProduct — soft-delete cascade to listings', () => {
  it('soft-deletes the product AND its listings with the same deleted_at', async () => {
    const client = catalogClient();
    const result = await deleteAdminProduct(client as never, 'p-1', { adminUserId: 'admin-1' });
    expect(result).toEqual({ ok: true });

    const products = client.tables.products as Row[];
    const listings = client.tables.merchant_products as Row[];
    const productDeletedAt = products.find((p) => p.id === 'p-1')?.deleted_at;
    expect(typeof productDeletedAt).toBe('string');
    // Same operation, same timestamp — not two different instants.
    expect(listings.find((l) => l.id === 'mp-1')?.deleted_at).toBe(productDeletedAt);
    expect(listings.find((l) => l.id === 'mp-2')?.deleted_at).toBe(productDeletedAt);
    // Another product's listings are untouched.
    expect(listings.find((l) => l.id === 'mp-3')?.deleted_at).toBeNull();
    expect(products.find((p) => p.id === 'p-2')?.deleted_at).toBeNull();
  });

  it('excludes the soft-deleted product’s listings from the lowest-price reader', async () => {
    const client = catalogClient();
    await deleteAdminProduct(client as never, 'p-1', { adminUserId: 'admin-1' });
    const prices = await getLowestMerchantPrices(client as never, ['p-1', 'p-2']);
    expect(prices.has('p-1')).toBe(false);
    // H-06 Task 1: one entry per currency — p-2's single listing
    // carries no currency_id, so it reads as assumed USD (never a
    // recorded USD price), with the original 1199 intact.
    const p2 = prices.get('p-2');
    expect(p2?.cheapestByCurrency).toHaveLength(1);
    expect(p2?.cheapestByCurrency[0]?.price).toBe(1199);
    expect(p2?.cheapestByCurrency[0]?.currencyCode).toBe('USD');
    expect(p2?.cheapestByCurrency[0]?.currencyAssumed).toBe(true);
    expect(p2?.merchantCount).toBe(1);
  });

  it('reports not found and touches no listing when the product does not exist', async () => {
    const client = catalogClient();
    const result = await deleteAdminProduct(client as never, 'p-gone', { adminUserId: 'admin-1' });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('Product not found.');
    expect(
      (client.tables.merchant_products as Row[]).every((l) => l.deleted_at === null)
    ).toBe(true);
  });

  it('re-running the delete on an already soft-deleted product retries the listing cascade', async () => {
    const client = createFakeSupabaseClient({
      products: [{ id: 'p-1', slug: 'macbook-air-13', deleted_at: '2026-11-20T00:00:00.000Z' }],
      merchant_products: [
        { id: 'mp-1', product_id: 'p-1', merchant_id: 'm-amazon', price: 999, in_stock: true, deleted_at: null },
      ],
      // Task 12 (F6): admin gate needs the profiles row (see catalogClient).
      profiles: [
        { id: 'admin-1', role_id: 'role-admin', roles: { name: 'admin', permissions: ['*'] } },
      ],
    });
    const result = await deleteAdminProduct(client as never, 'p-1', { adminUserId: 'admin-1' });
    expect(result).toEqual({ ok: true });
    expect(
      (client.tables.merchant_products as Row[])[0]?.deleted_at
    ).not.toBeNull();
  });

  it('fails LOUDLY when the listing cascade itself errors (product already soft-deleted, error surfaced)', async () => {
    const client = catalogClient();
    client.failUpdateOn(
      'merchant_products',
      () => true,
      { code: 'XX000', message: 'listing update boom' }
    );
    const result = await deleteAdminProduct(client as never, 'p-1', { adminUserId: 'admin-1' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('could not be soft-deleted');
    expect(result.error).toContain('listing update boom');
    // Loud partial state, honestly reported: the product IS
    // soft-deleted; the message tells the admin to re-delete to
    // retry the cascade.
    expect(
      (client.tables.products as Row[]).find((p) => p.id === 'p-1')?.deleted_at
    ).not.toBeNull();
  });

  it('never hard-deletes: the product row still exists after the delete', async () => {
    const client = catalogClient();
    await deleteAdminProduct(client as never, 'p-1', { adminUserId: 'admin-1' });
    expect((client.tables.products as Row[]).some((p) => p.id === 'p-1')).toBe(true);
    expect((client.tables.merchant_products as Row[]).some((l) => l.id === 'mp-1')).toBe(true);
  });
});

describe('assertProductExists — shared product-existence check', () => {
  it('returns exists:true for a live product id', async () => {
    const client = catalogClient();
    await expect(assertProductExists(client as never, 'p-1')).resolves.toEqual({
      exists: true,
    });
  });

  it('returns exists:false for an unknown product id', async () => {
    const client = catalogClient();
    await expect(assertProductExists(client as never, 'p-gone')).resolves.toEqual({
      exists: false,
    });
  });

  it('returns exists:false for a soft-deleted product id (H4)', async () => {
    const client = createFakeSupabaseClient({
      products: [
        { id: 'p-1', deleted_at: null },
        { id: 'p-2', deleted_at: '2026-11-20T00:00:00.000Z' },
      ],
    });
    // A soft-deleted row is not a live product: the three
    // guarded writers (pipeline G2 writer, eBay refresh, intake
    // approve) must all refuse it, exactly like an unknown id.
    await expect(assertProductExists(client as never, 'p-2')).resolves.toEqual({
      exists: false,
    });
    await expect(assertProductExists(client as never, 'p-1')).resolves.toEqual({
      exists: true,
    });
  });

  it('fails closed on a lookup error — never "assume it exists"', async () => {
    const client = catalogClient();
    client.failOn('products', { code: 'XX000', message: 'db down' });
    const result = await assertProductExists(client as never, 'p-1');
    expect(result.exists).toBe(false);
    expect(result.error).toContain('db down');
  });
});

describe('logRejectedOrphanListing — audit trail for rejected orphans', () => {
  it('writes one audit_logs row via the existing audit mechanism', async () => {
    const client = catalogClient();
    const result = await logRejectedOrphanListing(client as never, {
      productId: 'p-gone',
      merchantId: 'm-1',
      source: 'merchant-feed',
      reason: 'unknown-product: no products row for "p-gone"',
    });
    expect(result).toEqual({ logged: true });
    const rows = client.tables.audit_logs as Row[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: REJECTED_ORPHAN_AUDIT_ACTION,
      resource: 'merchant_products',
      resource_id: 'p-gone',
    });
    expect(rows[0]?.metadata).toMatchObject({
      merchantId: 'm-1',
      source: 'merchant-feed',
    });
  });

  it('never throws when the audit write itself cannot run', async () => {
    const throwing = {
      from: () => {
        throw new Error('no audit_logs table');
      },
    };
    await expect(
      logRejectedOrphanListing(throwing as never, {
        productId: 'p-gone',
        source: 'merchant-feed',
        reason: 'unknown-product',
      })
    ).resolves.toEqual({ logged: false });
  });
});

describe('checkMerchantIntegrity — read-only orphan detector', () => {
  it('counts orphans: listings whose product_id matches no live product', async () => {
    const client = createFakeSupabaseClient({
      products: [{ id: 'p-1' }, { id: 'p-2' }],
      merchant_products: [
        { id: 'mp-1', product_id: 'p-1', merchant_id: 'm-amazon' },
        { id: 'mp-2', product_id: 'p-2', merchant_id: 'm-amazon' },
        { id: 'mp-3', product_id: 'p-gone-1', merchant_id: 'm-amazon' },
        { id: 'mp-4', product_id: 'p-gone-1', merchant_id: 'm-bestbuy' },
        { id: 'mp-5', product_id: 'p-gone-2', merchant_id: 'm-bestbuy' },
      ],
    });
    const report = await checkMerchantIntegrity(client as never);
    expect(report.totalListings).toBe(5);
    expect(report.reachableListings).toBe(2);
    expect(report.orphanCount).toBe(3);
    expect(report.orphanProductIds.sort()).toEqual(['p-gone-1', 'p-gone-2']);
  });

  it('reports fkPresent as null (unknown) unless the caller supplies it — never guessed', async () => {
    const client = createFakeSupabaseClient({
      products: [{ id: 'p-1' }],
      merchant_products: [{ id: 'mp-1', product_id: 'p-1', merchant_id: 'm-amazon' }],
    });
    const unknown = await checkMerchantIntegrity(client as never);
    expect(unknown.fkPresent).toBeNull();
    expect(unknown.fkCheckSql).toBe(MERCHANT_INTEGRITY_FK_CHECK_SQL);
    expect(unknown.fkCheckSql).toContain('pg_constraint');
    const known = await checkMerchantIntegrity(client as never, { fkPresent: true });
    expect(known.fkPresent).toBe(true);
  });

  it('fails loudly when a read fails instead of reporting "0 orphans"', async () => {
    const client = createFakeSupabaseClient({
      products: [{ id: 'p-1' }],
      merchant_products: [{ id: 'mp-1', product_id: 'p-1', merchant_id: 'm-amazon' }],
    });
    client.failOn('merchant_products', { code: '42P01', message: 'relation does not exist' });
    await expect(checkMerchantIntegrity(client as never)).rejects.toThrow(
      /could not read merchant_products/
    );
  });

  it('performs no writes: the row store is unchanged', async () => {
    const client = catalogClient();
    const before = JSON.stringify(client.tables);
    await checkMerchantIntegrity(client as never);
    expect(JSON.stringify(client.tables)).toBe(before);
    expect(client.inserts).toHaveLength(0);
    expect(client.updates).toHaveLength(0);
    expect(client.deletes).toHaveLength(0);
  });

  it('excludes soft-deleted listings and treats a soft-deleted product as an orphan (M2)', async () => {
    const client = createFakeSupabaseClient({
      products: [
        { id: 'p-1', deleted_at: null },
        { id: 'p-2', deleted_at: '2026-11-20T00:00:00.000Z' },
      ],
      merchant_products: [
        { id: 'mp-1', product_id: 'p-1', merchant_id: 'm-amazon', deleted_at: null },
        { id: 'mp-2', product_id: 'p-2', merchant_id: 'm-amazon', deleted_at: null },
        { id: 'mp-3', product_id: 'p-2', merchant_id: 'm-bestbuy', deleted_at: '2026-11-20T00:00:00.000Z' },
        { id: 'mp-4', product_id: 'p-gone', merchant_id: 'm-amazon', deleted_at: null },
      ],
    });
    const report = await checkMerchantIntegrity(client as never);
    // Before the fix (no deleted_at filter): totalListings 4,
    // reachableListings 3 (p-2 counted live, so mp-2 AND mp-3
    // counted reachable), orphanCount 1 (mp-4 only). After:
    // mp-3 is not counted at all (already dead) and mp-2 is an
    // orphan (its product is soft-deleted).
    expect(report.totalListings).toBe(3);
    expect(report.reachableListings).toBe(1);
    expect(report.orphanCount).toBe(2);
    expect(report.orphanProductIds.sort()).toEqual(['p-2', 'p-gone']);
  });
});

describe('getRealListingCoverage — live rows + separate orphan bucket (M2)', () => {
  it('excludes soft-deleted rows and reports orphans separately without changing the other totals', async () => {
    const client = createFakeSupabaseClient({
      products: [
        { id: 'p-1', deleted_at: null },
        { id: 'p-2', deleted_at: '2026-11-20T00:00:00.000Z' },
      ],
      merchant_products: [
        { id: 'mp-1', product_id: 'p-1', merchant_id: 'm-amazon', url: 'https://www.ebay.com/itm/111', merchant_sku: '111', deleted_at: null },
        { id: 'mp-2', product_id: 'p-gone', merchant_id: 'm-amazon', url: 'https://www.ebay.com/itm/222', merchant_sku: '222', deleted_at: null },
        { id: 'mp-3', product_id: 'p-1', merchant_id: 'm-amazon', url: 'https://www.ebay.com/itm/333', merchant_sku: '333', deleted_at: '2026-11-20T00:00:00.000Z' },
        { id: 'mp-4', product_id: 'p-1', merchant_id: 'm-amazon', url: 'https://www.ebay.com/sch/i.html?_nkw=x', merchant_sku: null, deleted_at: null },
      ],
    });
    const coverage = await getRealListingCoverage(client as never);
    // Before the fix (no deleted_at filter, no orphan bucket):
    // totalRows 4, realListings 3, searchUrlOnly 1,
    // realShare 3/4. After: the soft-deleted mp-3 drops out of
    // every total, and mp-2 is reported in the separate
    // orphanRows bucket (1) — it still counts in realListings
    // by URL+SKU shape, so the admin totals keep their meaning.
    expect(coverage.totalRows).toBe(3);
    expect(coverage.realListings).toBe(2);
    expect(coverage.searchUrlOnly).toBe(1);
    expect(coverage.realShare).toBeCloseTo(2 / 3);
    expect(coverage.orphanRows).toBe(1);
    expect(coverage.tableMissing).toBe(false);
  });

  it('reports orphanRows as null (unknown) when the products read fails, never a guessed count', async () => {
    const client = createFakeSupabaseClient({
      products: [{ id: 'p-1', deleted_at: null }],
      merchant_products: [
        { id: 'mp-1', product_id: 'p-1', merchant_id: 'm-amazon', url: 'https://www.ebay.com/itm/111', merchant_sku: '111', deleted_at: null },
      ],
    });
    client.failOn('products', { code: 'XX000', message: 'products unreadable' });
    const coverage = await getRealListingCoverage(client as never);
    // The coverage numbers themselves survive: only the
    // additive orphan bucket is unknown.
    expect(coverage.totalRows).toBe(1);
    expect(coverage.realListings).toBe(1);
    expect(coverage.orphanRows).toBeNull();
    expect(coverage.tableMissing).toBe(false);
  });
});

describe('seed pre-flight guard — fail loudly on a missing/partial catalog', () => {
  const readSeed = (rel: string) =>
    readFileSync(join(process.cwd(), rel), 'utf8');
  const guardBlock = (sql: string) => {
    const start = sql.indexOf('-- Pre-flight guard');
    const end = sql.indexOf('END $$;', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return sql.slice(start, end + 'END $$;'.length);
  };

  it('both seed files carry the guard before any merchant_products insert', () => {
    for (const rel of [
      'supabase/seed-demo-data.sql',
      'supabase/seed-part2-merchants-deals.sql',
    ]) {
      const sql = readSeed(rel);
      const guard = guardBlock(sql);
      expect(guard).toContain('RAISE EXCEPTION');
      expect(guard).toContain('matched <> 10');
      expect(guard).toContain('deleted_at IS NULL');
      // The guard runs BEFORE the first merchant_products insert.
      expect(sql.indexOf('-- Pre-flight guard')).toBeLessThan(
        sql.indexOf('INSERT INTO merchant_products')
      );
    }
  });

  it('the guard text is identical in both seed files (kept in sync)', () => {
    expect(guardBlock(readSeed('supabase/seed-demo-data.sql'))).toBe(
      guardBlock(readSeed('supabase/seed-part2-merchants-deals.sql'))
    );
  });
});

describe('check-merchant-integrity script — read-only by construction', () => {
  it('uses the shared detector, issues no writes, and is wired as an npm script', () => {
    const script = readFileSync(
      join(process.cwd(), 'scripts/check-merchant-integrity.ts'),
      'utf8'
    );
    expect(script).toContain('checkMerchantIntegrity');
    for (const write of ['.insert(', '.update(', '.delete(', '.upsert(', '.rpc(']) {
      expect(script).not.toContain(write);
    }
    const pkg = JSON.parse(
      readFileSync(join(process.cwd(), 'package.json'), 'utf8')
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts['check:merchant-integrity']).toBe(
      'tsx scripts/check-merchant-integrity.ts'
    );
  });
});

describe('duplicate (merchant_id, product_id) prevention', () => {
  it('migration 005 declares UNIQUE (merchant_id, product_id) and the product FK ON DELETE CASCADE', () => {
    const migration = readFileSync(
      join(process.cwd(), 'supabase/migrations/20260710074340_005_merchant_commerce_tables.sql'),
      'utf8'
    );
    expect(migration).toContain('UNIQUE (merchant_id, product_id)');
    expect(migration).toContain(
      'product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE'
    );
  });

  it('a second pipeline write for the same pair UPDATES instead of inserting a duplicate row', async () => {
    const client = catalogClient();
    const input: PipelineMerchantListingInput = {
      productId: 'p-1',
      retailerId: 'm-ebay',
      retailerSlug: 'ebay',
      sku: '123456789',
      url: 'https://www.ebay.com/itm/123456789',
      price: 999,
      currency: 'USD',
      availability: 'in_stock',
      fetchedAt: '2026-11-22T10:00:00.000Z',
    };
    const first = await writePipelineMerchantListing(client as never, input);
    expect(first.outcome).toBe('inserted');
    // The writer finds the (m-ebay, p-1) pair it just created and
    // updates it — no second row for the pair.
    const second = await writePipelineMerchantListing(client as never, {
      ...input,
      price: 949,
    });
    expect(second.outcome).toBe('updated');
    const pairRows = (client.tables.merchant_products as Row[]).filter(
      (l) => l.product_id === 'p-1' && l.merchant_id === 'm-ebay'
    );
    expect(pairRows).toHaveLength(1);
    expect(pairRows[0]?.price).toBe(949);
  });
});
