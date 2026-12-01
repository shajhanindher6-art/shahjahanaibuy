/**
 * Phase 4 (Audit 3) — the read-only data-quality report script
 * (scripts/report-data-quality.ts).
 *
 * The script reads the live tables with SELECTs only and reports
 * per-product gaps + catalog totals + a deal-expiry watch + a
 * likely-demo heuristic. These tests run it against a fake client
 * (no DB, no credentials) and pin:
 * - the gap flags for a clean-ish row, a gap-filled row, and a
 *   duplicate-GTIN twin;
 * - the deal-expiry watch (expiring soon vs already expired);
 * - the likely-demo heuristic (seed signature only);
 * - the read-only guarantee: the script file contains no write
 *   call of any kind.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildDataQualityReport,
  DEAL_EXPIRY_WATCH_DAYS,
  type DataQualityReport,
} from '@/scripts/report-data-quality';

type Row = Record<string, unknown>;

function fakeClient(tables: Record<string, Row[]>) {
  return {
    from(table: string) {
      return {
        select() {
          return {
            limit: async () => ({ data: tables[table] ?? [], error: null }),
          };
        },
      };
    },
  };
}

const NOW = new Date('2026-11-22T12:00:00.000Z');

function baseTables(): Record<string, Row[]> {
  return {
    products: [
      {
        id: 'p-clean',
        slug: 'clean-laptop',
        name: 'Clean Laptop',
        brand: 'Acme',
        gtin: '4006381333931',
        model_number: 'CL-1',
        image_url: 'https://images.example.com/clean.jpg',
        data_freshness: '2026-11-22T10:00:00.000Z',
        price_verification_status: 'verified',
      },
      {
        id: 'p-gaps',
        slug: 'gap-phone',
        name: 'Gap Phone',
        brand: 'Beta',
        gtin: null,
        model_number: null,
        image_url: 'http://images.example.com/gap.jpg',
        data_freshness: '2026-11-02T07:13:52.000Z',
        price_verification_status: 'unverified',
      },
      {
        id: 'p-twin',
        slug: 'clean-laptop-twin',
        name: 'Clean Laptop',
        brand: 'Acme',
        gtin: '4006381333931',
        model_number: 'CL-1',
        image_url: null,
        data_freshness: '2026-11-22T10:00:00.000Z',
        price_verification_status: 'unverified',
      },
    ],
    merchants: [
      { id: 'm-amazon', slug: 'amazon' },
      { id: 'm-bestbuy', slug: 'best-buy' },
    ],
    merchant_products: [
      {
        product_id: 'p-clean',
        merchant_id: 'm-bestbuy',
        url: 'https://www.bestbuy.com/site/clean-laptop/1234567.p?skuId=1234567',
        merchant_sku: '1234567',
        currency_id: 'cur-usd',
        price_source: 'merchant-feed',
        price_verification_status: 'verified',
        price_verified_at: '2026-11-22T10:00:00.000Z',
        updated_at: '2026-11-22T10:00:00.000Z',
        last_synced_at: '2026-11-22T10:00:00.000Z',
      },
      {
        // Seed-signature row: manual intake, no SKU, touched at
        // the seed timestamp — the likely-demo heuristic must
        // catch exactly this one.
        product_id: 'p-gaps',
        merchant_id: 'm-amazon',
        url: 'https://www.amazon.com/s?k=gap+phone',
        merchant_sku: null,
        currency_id: null,
        price_source: 'manual-intake',
        price_verification_status: 'unverified',
        price_verified_at: null,
        updated_at: '2026-11-02T07:13:52.000Z',
        last_synced_at: null,
      },
      {
        product_id: 'p-twin',
        merchant_id: 'm-bestbuy',
        url: 'https://www.bestbuy.com/site/clean-laptop/1234567.p?skuId=1234567',
        merchant_sku: '1234567',
        currency_id: 'cur-usd',
        price_source: 'merchant-feed',
        price_verification_status: 'unverified',
        price_verified_at: null,
        updated_at: '2026-11-22T10:00:00.000Z',
        last_synced_at: '2026-11-22T10:00:00.000Z',
      },
    ],
    product_images: [
      { product_id: 'p-clean', url: 'https://images.example.com/clean.jpg' },
      { product_id: 'p-gaps', url: 'data:image/png;base64,AAAA' },
    ],
    product_attributes: [{ product_id: 'p-clean', key: 'ram_gb' }],
    price_history: [
      { product_id: 'p-clean', recorded_at: '2026-11-22T10:00:00.000Z' },
      { product_id: 'p-twin', recorded_at: '2026-11-22T10:00:00.000Z' },
    ],
    product_sources: [
      { product_id: 'p-clean', provider_key: 'bestbuy', last_fetched_at: '2026-11-22T10:00:00.000Z' },
    ],
    deals: [
      {
        id: 'd-soon',
        title: 'Clean Laptop — 10% off',
        product_id: 'p-clean',
        end_at: '2026-11-25T12:00:00.000Z',
        active: true,
      },
      {
        id: 'd-expired',
        title: 'Gap Phone — 20% off',
        product_id: 'p-gaps',
        end_at: '2026-11-20T12:00:00.000Z',
        active: true,
      },
      {
        id: 'd-later',
        title: 'Twin — 5% off',
        product_id: 'p-twin',
        end_at: '2026-12-22T12:00:00.000Z',
        active: true,
      },
      { id: 'd-off', title: 'Off deal', product_id: 'p-clean', end_at: '2026-11-23T12:00:00.000Z', active: false },
    ],
  };
}

function bySlug(report: DataQualityReport, slug: string) {
  return report.products.find((p) => p.slug === slug)!;
}

describe('buildDataQualityReport — per-product gaps', () => {
  it('flags nothing material on a clean, verified, fresh product', async () => {
    const report = await buildDataQualityReport(fakeClient(baseTables()) as never, { now: NOW });
    const clean = bySlug(report, 'clean-laptop');
    expect(clean.missingGtin).toBe(false);
    expect(clean.modelStatus).toBe('present');
    expect(clean.missingImage).toBe(false);
    expect(clean.invalidImageUrl).toBe(false);
    expect(clean.invalidGalleryImages).toBe(0);
    expect(clean.noMerchantListing).toBe(false);
    expect(clean.merchantSkuMissing).toBe(false);
    expect(clean.merchantUrlInvalid).toBe(false);
    expect(clean.currencyMissing).toBe(false);
    expect(clean.priceAgeDays).toBe(0);
    expect(clean.priceStale).toBe(false);
    expect(clean.verificationStatus).toBe('verified');
    expect(clean.noPriceHistory).toBe(false);
    expect(clean.noProductSource).toBe(false);
  });

  it('flags every gap on the gap-filled product', async () => {
    const report = await buildDataQualityReport(fakeClient(baseTables()) as never, { now: NOW });
    const gaps = bySlug(report, 'gap-phone');
    expect(gaps.missingGtin).toBe(true);
    expect(gaps.modelStatus).toBe('missing');
    expect(gaps.missingImage).toBe(false); // has an image_url, but it is invalid
    expect(gaps.invalidImageUrl).toBe(true); // http: URL
    expect(gaps.invalidGalleryImages).toBe(1); // data: gallery URL
    expect(gaps.noMerchantListing).toBe(false);
    expect(gaps.merchantSkuMissing).toBe(true);
    // The Amazon listing URL is a search page — the merchant-URL
    // rule for amazon does not exist, so it is "unchecked", not
    // "invalid" (unknown retailer passes vacuously by design).
    expect(gaps.merchantUrlInvalid).toBe(false);
    expect(gaps.merchantUrlUnknownRetailer).toBe(true);
    expect(gaps.currencyMissing).toBe(true);
    expect(gaps.priceAgeDays).toBe(20);
    expect(gaps.priceStale).toBe(true);
    expect(gaps.verificationStatus).toBe('unverified');
    expect(gaps.noPriceHistory).toBe(true);
    expect(gaps.noProductSource).toBe(true);
  });

  it('detects the duplicate GTIN + duplicate name/brand twin', async () => {
    const report = await buildDataQualityReport(fakeClient(baseTables()) as never, { now: NOW });
    expect(bySlug(report, 'clean-laptop').duplicateGtin).toBe(true);
    expect(bySlug(report, 'clean-laptop-twin').duplicateGtin).toBe(true);
    expect(bySlug(report, 'gap-phone').duplicateGtin).toBe(false);
    expect(bySlug(report, 'clean-laptop').duplicateNameBrand).toBe(true);
    expect(bySlug(report, 'clean-laptop-twin').duplicateNameBrand).toBe(true);
    expect(report.duplicates.gtin).toHaveLength(1);
    expect(report.duplicates.gtin[0].slugs).toEqual(['clean-laptop', 'clean-laptop-twin']);
    expect(report.duplicates.nameBrand).toHaveLength(1);
  });

  it('totals count the catalog honestly', async () => {
    const report = await buildDataQualityReport(fakeClient(baseTables()) as never, { now: NOW });
    expect(report.productsChecked).toBe(3);
    expect(report.totals.missingGtin).toBe(1);
    expect(report.totals.verified).toBe(1);
    expect(report.totals.priceStale).toBe(1);
    expect(report.totals.noProductSource).toBe(2);
    expect(report.totals.duplicateGtin).toBe(2);
  });
});

describe('buildDataQualityReport — deal-expiry watch', () => {
  it('lists deals expiring within the watch window and already-expired active deals', async () => {
    const report = await buildDataQualityReport(fakeClient(baseTables()) as never, { now: NOW });
    expect(report.deals.active).toBe(3);
    expect(report.deals.expiringSoon).toHaveLength(1);
    expect(report.deals.expiringSoon[0].title).toBe('Clean Laptop — 10% off');
    expect(report.deals.expiringSoon[0].daysLeft).toBe(3);
    expect(report.deals.expired).toHaveLength(1);
    expect(report.deals.expired[0].title).toBe('Gap Phone — 20% off');
    // The far-future deal and the inactive deal are in neither list.
    expect(DEAL_EXPIRY_WATCH_DAYS).toBe(7);
  });
});

describe('buildDataQualityReport — likely-demo heuristic', () => {
  it('catches only the seed-signature merchant row', async () => {
    const report = await buildDataQualityReport(fakeClient(baseTables()) as never, { now: NOW });
    expect(report.likelyDemo.count).toBe(1);
    expect(report.likelyDemo.slugs).toEqual(['gap-phone']);
  });

  it('does not flag a fresh manual-intake row with a SKU', async () => {
    const tables = baseTables();
    tables.merchant_products = tables.merchant_products.map((row) =>
      row.product_id === 'p-gaps'
        ? { ...row, merchant_sku: 'B08XYZ', updated_at: '2026-11-22T10:00:00.000Z' }
        : row
    );
    const report = await buildDataQualityReport(fakeClient(tables) as never, { now: NOW });
    expect(report.likelyDemo.count).toBe(0);
  });
});

describe('buildDataQualityReport — defensive reads', () => {
  it('reports a table as unavailable instead of dying when it cannot be read', async () => {
    const client = {
      from(table: string) {
        return {
          select: () => ({
            limit: async () => {
              if (table === 'product_sources') {
                return { data: null, error: { message: 'relation "product_sources" does not exist' } };
              }
              return { data: baseTables()[table] ?? [], error: null };
            },
          }),
        };
      },
    };
    const report = await buildDataQualityReport(client as never, { now: NOW });
    expect(report.unavailable.product_sources).toContain('does not exist');
    expect(report.productsChecked).toBe(3);
    // With no product_sources readable, every product lacks a source.
    expect(report.totals.noProductSource).toBe(3);
  });
});

describe('report-data-quality.ts — read-only guarantee', () => {
  it('contains no write call of any kind', () => {
    const source = readFileSync(join(process.cwd(), 'scripts/report-data-quality.ts'), 'utf8');
    for (const writeCall of ['.insert(', '.update(', '.delete(', '.upsert(', '.rpc(']) {
      expect(source, `must not contain ${writeCall}`).not.toContain(writeCall);
    }
    // No destructive SQL words either (the file must not even
    // contain them as documentation examples).
    for (const word of ['INSERT INTO', 'UPDATE ', 'DELETE FROM', 'DROP TABLE', 'TRUNCATE']) {
      expect(source, `must not contain ${word}`).not.toContain(word);
    }
  });
});
