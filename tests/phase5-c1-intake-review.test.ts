/**
 * Phase 5, WS1 (C1) — reviewIntakeRows strengthening tests.
 *
 * Review is the server-side gate every approve re-runs: it must
 * now reject a listing URL whose host does not match the
 * merchant, a SKU that breaks the merchant's format rule, and a
 * missing / unknown / unsupported currency — before the row can
 * reach the plan (and therefore before it can reach the
 * 9-point gate or any verified stamp). A rejected row is an
 * 'error' row: it is never inserted (planIntakeInsert excludes
 * it), so no verified stamp can be conferred from it.
 */

import { describe, it, expect } from 'vitest';
import {
  reviewIntakeRows,
  planIntakeInsert,
  parseIntakeCsv,
  type IntakeCatalogContext,
  type IntakeRowInput,
} from '@/services/catalog-intake';

function context(): IntakeCatalogContext {
  return {
    existingSlugs: new Set<string>(),
    existingNameBrands: new Map<string, string>(),
    existingGtins: new Map<string, string>(),
    existingModels: new Map<string, string>(),
    existingModelsBySlug: new Map<string, string | null>(),
    knownMerchants: new Map<string, string>([
      ['ebay', 'm-ebay'],
      ['best buy', 'm-bestbuy'],
      ['amazon', 'm-amazon'],
    ]),
    merchantSlugsById: new Map<string, string>([
      ['m-ebay', 'ebay'],
      ['m-bestbuy', 'best-buy'],
      ['m-amazon', 'amazon'],
    ]),
    knownCurrencies: new Map<string, string>([
      ['USD', 'c-usd'],
      ['EUR', 'c-eur'],
      // In the DB but NOT a supported (51-list) code — the
      // strict-currency leg must reject it.
      ['ZZZ', 'c-zzz'],
    ]),
  };
}

function ebayRow(over: Partial<IntakeRowInput> = {}): IntakeRowInput {
  return {
    rowNumber: 2,
    name: 'MacBook Air 13',
    slug: 'macbook-air-13',
    brand: 'Apple',
    category: 'Laptops',
    price: '999',
    currency: 'USD',
    merchant: 'ebay',
    gtin: '719192194052',
    sku: '123456789',
    listingUrl: 'https://www.ebay.com/itm/123456789',
    ...over,
  };
}

describe('Phase 5 WS1 — reviewIntakeRows listing URL / SKU / currency', () => {
  it('a valid eBay row passes and the listing URL rides the insert plan', () => {
    const review = reviewIntakeRows([ebayRow()], context());
    expect(review.rows[0]?.status).toBe('valid');
    expect(review.rows[0]?.data?.listingUrl).toBe('https://www.ebay.com/itm/123456789');
    const plans = planIntakeInsert(review.rows);
    expect(plans).toHaveLength(1);
    expect(plans[0]?.merchantProduct.url).toBe('https://www.ebay.com/itm/123456789');
    expect(plans[0]?.merchantProduct.merchantSku).toBe('123456789');
  });

  it('a listing URL on the wrong host is rejected (never inserted)', () => {
    const review = reviewIntakeRows(
      [ebayRow({ listingUrl: 'https://evil.example.com/itm/123456789' })],
      context()
    );
    expect(review.rows[0]?.status).toBe('error');
    expect(review.rows[0]?.errors).toContainEqual(
      expect.objectContaining({ field: 'listing_url' })
    );
    expect(planIntakeInsert(review.rows)).toHaveLength(0);
  });

  it('a merchant search-results URL is rejected, not a product page', () => {
    const review = reviewIntakeRows(
      [ebayRow({ listingUrl: 'https://www.ebay.com/sch/i.html?_nkw=macbook' })],
      context()
    );
    expect(review.rows[0]?.status).toBe('error');
    expect(review.rows[0]?.errors).toContainEqual(
      expect.objectContaining({ field: 'listing_url' })
    );
    expect(planIntakeInsert(review.rows)).toHaveLength(0);
  });

  it('an eBay row with no listing URL is rejected — the listing cannot be verified without it', () => {
    const { listingUrl: _dropped, ...row } = ebayRow();
    void _dropped;
    const review = reviewIntakeRows([row], context());
    expect(review.rows[0]?.status).toBe('error');
    expect(review.rows[0]?.errors).toContainEqual(
      expect.objectContaining({ field: 'listing_url' })
    );
    expect(planIntakeInsert(review.rows)).toHaveLength(0);
  });

  it('a SKU that breaks the merchant format rule is rejected', () => {
    // Best Buy SKUs are digits-only; 'SKU-123' is malformed.
    const row: IntakeRowInput = {
      rowNumber: 2,
      name: 'Insignia TV 43',
      slug: 'insignia-tv-43',
      brand: 'Insignia',
      category: 'TVs',
      price: '299',
      currency: 'USD',
      merchant: 'Best Buy',
      sku: 'SKU-123',
    };
    const review = reviewIntakeRows([row], context());
    expect(review.rows[0]?.status).toBe('error');
    expect(review.rows[0]?.errors).toContainEqual(
      expect.objectContaining({ field: 'sku' })
    );
    expect(planIntakeInsert(review.rows)).toHaveLength(0);
  });

  it('a numeric Best Buy SKU passes the merchant rule', () => {
    const row: IntakeRowInput = {
      rowNumber: 2,
      name: 'Insignia TV 43',
      slug: 'insignia-tv-43',
      brand: 'Insignia',
      category: 'TVs',
      price: '299',
      currency: 'USD',
      merchant: 'Best Buy',
      sku: '1234567',
    };
    const review = reviewIntakeRows([row], context());
    expect(review.rows[0]?.status).toBe('valid');
  });

  it('(8) missing, unknown, and unsupported currency are all rejected — never inserted', () => {
    const rows = [
      ebayRow({ rowNumber: 2, currency: '' }),
      ebayRow({ rowNumber: 3, currency: 'XXX' }),
      ebayRow({ rowNumber: 4, currency: 'ZZZ' }),
    ];
    const review = reviewIntakeRows(rows, context());
    expect(review.summary.errors).toBe(3);
    for (const reviewed of review.rows) {
      expect(reviewed.status).toBe('error');
      expect(reviewed.errors).toContainEqual(
        expect.objectContaining({ field: 'currency' })
      );
      // No verified stamp can be conferred from an error row:
      // it carries no validated data and the plan excludes it.
      expect(reviewed.data).toBeNull();
    }
    expect(planIntakeInsert(review.rows)).toHaveLength(0);
  });

  it('a supported non-USD currency passes (EUR)', () => {
    const review = reviewIntakeRows([ebayRow({ currency: 'EUR' })], context());
    expect(review.rows[0]?.status).toBe('valid');
    expect(review.rows[0]?.data?.currency).toBe('EUR');
  });

  it('the CSV listing_url column is parsed and validated like the eBay URL', () => {
    const csv =
      'name,slug,brand,category,price,currency,merchant,sku,listing_url\n' +
      'MacBook Air 13,macbook-air-13,Apple,Laptops,999,USD,ebay,123456789,https://evil.example.com/itm/1\n';
    const { rows } = parseIntakeCsv(csv);
    expect(rows[0]?.listingUrl).toBe('https://evil.example.com/itm/1');
    const review = reviewIntakeRows(rows, context());
    expect(review.rows[0]?.status).toBe('error');
    expect(review.rows[0]?.errors).toContainEqual(
      expect.objectContaining({ field: 'listing_url' })
    );
  });
});
