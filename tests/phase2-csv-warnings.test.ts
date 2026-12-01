/**
 * Phase 2 — CSV honesty warnings (services/providers/csv-provider.ts).
 *
 * Additive only: the two fabrications the CSV provider has always
 * performed (a random `csv-` id when the row has none, $0 when
 * the row has no price) now surface as warnings instead of
 * loading silently. Behaviour is unchanged — the rows still load,
 * exactly as the existing tests pin — but callers can now tell a
 * loaded row from an honest one.
 */
import { describe, expect, it } from 'vitest';
import { CsvProvider, mapCsvRowWithReason } from '@/services/providers/csv-provider';

describe('mapCsvRowWithReason — warnings (Phase 2)', () => {
  // Phase 4 (Audit 3): a row with no currency column is REJECTED
  // (never assumed USD), so the warning tests below carry an
  // explicit currency — the warning under test is the id/price
  // one, not the currency one.
  it('warns fabricated-external-id when the row has no id column', () => {
    const { product, reason, warnings } = mapCsvRowWithReason(
      { name: 'Widget', price: '99', currency: 'USD' },
      'unknown',
      2
    );
    expect(reason).toBeNull();
    expect(product?.externalId).toMatch(/^csv-/);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('fabricated-external-id');
  });

  it('warns missing-price-stored-as-0 when the row has no price column', () => {
    const { product, reason, warnings } = mapCsvRowWithReason(
      { id: 'W-1', name: 'Widget', currency: 'USD' },
      'unknown',
      6
    );
    expect(reason).toBeNull();
    expect(product?.price).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('missing-price-stored-as-0');
  });

  it('warns about both when the row has neither an id nor a price', () => {
    const { product, warnings } = mapCsvRowWithReason(
      { name: 'Widget', currency: 'USD' },
      'unknown',
      7
    );
    expect(product).not.toBeNull();
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('fabricated-external-id');
    expect(warnings[1]).toContain('missing-price-stored-as-0');
  });

  it('warns nothing for a complete row', () => {
    const { product, warnings } = mapCsvRowWithReason(
      { id: 'W-1', name: 'Widget', price: '99', currency: 'USD' },
      'unknown',
      8
    );
    expect(product?.externalId).toBe('W-1');
    expect(warnings).toEqual([]);
  });

  it('a rejected row carries no product warnings', () => {
    const { product, reason, warnings } = mapCsvRowWithReason({ price: '999' }, 'unknown', 3);
    expect(product).toBeNull();
    expect(reason).toContain('missing name');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('fabricated-external-id');
  });
});

describe('CsvProvider.getLastLoadWarnings (Phase 2)', () => {
  it('surfaces warnings with row numbers after a load', async () => {
    const csv = [
      'name,price,brand,currency',
      'Good Laptop,999,Acme,USD',
      'No Price Widget,,Acme,USD',
      'No Id Widget,49,Acme,USD',
    ].join('\n');
    const provider = new CsvProvider({ csv });
    const products = await provider.search({ query: '', limit: 10 });
    expect(products).toHaveLength(3);

    const warnings = provider.getLastLoadWarnings();
    // Row 2 (Good Laptop) has a price but no id → 1 warning.
    // Row 3 (No Price Widget) has no id and no price → 2 warnings.
    // Row 4 (No Id Widget) has a price but no id → 1 warning.
    expect(warnings).toHaveLength(4);
    expect(warnings.map((w) => w.rowNumber)).toEqual([2, 3, 3, 4]);
    expect(warnings.filter((w) => w.warning.includes('fabricated-external-id'))).toHaveLength(3);
    expect(warnings.filter((w) => w.warning.includes('missing-price-stored-as-0'))).toHaveLength(1);
  });

  it('returns an empty list before any load', () => {
    const provider = new CsvProvider({ csv: 'name,price\nWidget,99\n' });
    expect(provider.getLastLoadWarnings()).toEqual([]);
  });
});

describe('mapCsvRowWithReason — currency + URL + image validation (Phase 4, Audit 3)', () => {
  it('rejects a row with no currency column — USD is never assumed', () => {
    const { product, reason } = mapCsvRowWithReason(
      { id: 'W-1', name: 'Widget', price: '99' },
      'unknown',
      2
    );
    expect(product).toBeNull();
    expect(reason).toContain('missing currency');
    expect(reason).toContain('never assumed');
  });

  it('keeps an explicit non-USD currency as-is (no conversion, no default)', () => {
    const { product, reason } = mapCsvRowWithReason(
      { id: 'W-1', name: 'Widget', price: '99', currency: 'EUR' },
      'unknown',
      2
    );
    expect(reason).toBeNull();
    expect(product?.currency).toBe('EUR');
  });

  it('drops invalid image URLs at map time and warns with the count', () => {
    const { product, warnings } = mapCsvRowWithReason(
      {
        id: 'W-1',
        name: 'Widget',
        price: '99',
        currency: 'USD',
        // Note: a data: URL cannot be used here — the image list
        // splits on ';' too, so it would split mid-URL. The
        // javascript: + http: cases cover the same drop rule.
        images: 'https://example.com/ok.jpg|javascript:alert(1)|http://example.com/downgrade.jpg',
      },
      'unknown',
      2
    );
    expect(product?.images).toEqual(['https://example.com/ok.jpg']);
    expect(warnings.some((w) => w.includes('dropped-invalid-images'))).toBe(true);
    expect(warnings.some((w) => w.includes('2 of 3'))).toBe(true);
  });

  it('drops a non-https product URL at map time and warns', () => {
    const { product, warnings } = mapCsvRowWithReason(
      { id: 'W-1', name: 'Widget', price: '99', currency: 'USD', url: 'http://example.com/p/1' },
      'unknown',
      2
    );
    expect(product?.url).toBeUndefined();
    expect(warnings.some((w) => w.includes('dropped-invalid-url'))).toBe(true);
    const kept = mapCsvRowWithReason(
      { id: 'W-1', name: 'Widget', price: '99', currency: 'USD', url: 'https://example.com/p/1' },
      'unknown',
      2
    );
    expect(kept.product?.url).toBe('https://example.com/p/1');
  });
});
