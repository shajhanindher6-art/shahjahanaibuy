/**
 * Phase 2 — quality-score specs rewire (template coverage),
 * GS1 delegation, and the currency Zod gate.
 *
 * Covers:
 * - computeProductQualityScore: specCoverage (0..1) replaces the
 *   count bands when the caller computed it; the bands remain
 *   the fallback when coverage is absent.
 * - isValidGtin delegates to the single GS1 implementation
 *   (lib/gtin.ts) — the local copy is gone.
 * - validateRawProduct: currency must be a supported ISO code —
 *   'XXX' and 'ZZZ' are rejected, 'usd' passes (upper-cased
 *   downstream), 'US' fails.
 */
import { describe, expect, it } from 'vitest';
import {
  computeProductQualityScore,
  isValidGtin,
} from '@/services/product-quality-score';
import { validateRawProduct } from '@/services/pipeline/validation';

const PRODUCT = {
  name: 'Samsung Galaxy S24 Ultra 256GB (Unlocked) - Titanium Black',
  brand: 'Samsung',
  category: 'smartphone',
  description: 'A flagship phone.',
  imageUrl: 'https://pisces.bbystatic.com/image2/BestBuy_US/images/products/6413/6413523_sd.jpg',
  gtin: '036000291452',
  modelNumber: 'SM-S928UZKAXAA',
};

function specsDimension(result: ReturnType<typeof computeProductQualityScore>) {
  return result.dimensions.find((d) => d.key === 'specs');
}

describe('computeProductQualityScore — spec coverage (Phase 2)', () => {
  it('scores coverage × 100 when specCoverage is provided (0.5 → 10 of 20 points)', () => {
    const result = computeProductQualityScore(PRODUCT, { specCount: 6, specCoverage: 0.5 });
    const specs = specsDimension(result);
    expect(specs?.points).toBe(10);
    expect(specs?.missingFields).toContain('more specs');
  });

  it('coverage 0 scores 0 even when attributes exist (all unknown keys)', () => {
    const result = computeProductQualityScore(PRODUCT, { specCount: 6, specCoverage: 0 });
    const specs = specsDimension(result);
    expect(specs?.points).toBe(0);
    expect(specs?.missingFields).toContain('specs');
  });

  it('coverage 1 scores full marks', () => {
    const result = computeProductQualityScore(PRODUCT, { specCount: 7, specCoverage: 1 });
    expect(specsDimension(result)?.points).toBe(20);
    expect(specsDimension(result)?.missingFields).toEqual([]);
  });

  it('falls back to the count bands when specCoverage is absent (6 → 100)', () => {
    const result = computeProductQualityScore(PRODUCT, { specCount: 6 });
    expect(specsDimension(result)?.points).toBe(20);
  });

  it('falls back to the count bands when specCoverage is null (3 → 70)', () => {
    const result = computeProductQualityScore(PRODUCT, { specCount: 3, specCoverage: null });
    expect(specsDimension(result)?.points).toBe(14);
  });
});

describe('isValidGtin — delegates to lib/gtin.ts (Phase 2)', () => {
  it('accepts a GS1-valid GTIN and rejects a bad check digit', () => {
    expect(isValidGtin('036000291452')).toBe(true);
    expect(isValidGtin('036000291453')).toBe(false);
  });

  it('rejects non-numeric and empty values', () => {
    expect(isValidGtin('not-a-gtin')).toBe(false);
    expect(isValidGtin(null)).toBe(false);
    expect(isValidGtin(undefined)).toBe(false);
  });
});

describe('validateRawProduct — currency must be a supported code (Phase 2)', () => {
  const base = {
    externalId: 'ext-1',
    retailerSlug: 'amazon',
    name: 'Widget',
    price: 299,
    currency: 'USD',
    availability: 'in_stock' as const,
  };

  it('accepts USD', () => {
    expect(validateRawProduct(base).success).toBe(true);
  });

  it('accepts lowercase usd (upper-cased downstream)', () => {
    expect(validateRawProduct({ ...base, currency: 'usd' }).success).toBe(true);
  });

  it('rejects XXX (the ISO "no currency" code)', () => {
    const result = validateRawProduct({ ...base, currency: 'XXX' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.currency).toBeDefined();
  });

  it('rejects an unknown 3-letter code', () => {
    const result = validateRawProduct({ ...base, currency: 'ZZZ' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.currency).toBeDefined();
  });

  it('rejects a 2-letter code', () => {
    const result = validateRawProduct({ ...base, currency: 'US' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.errors.currency).toBeDefined();
  });
});
