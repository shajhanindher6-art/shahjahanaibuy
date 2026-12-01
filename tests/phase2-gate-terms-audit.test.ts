/**
 * Phase 2 — verification gate, Best Buy terms, price-source
 * mapping, and the import audit-log record.
 *
 * Pure functions, no DB, no network.
 */
import { describe, expect, it } from 'vitest';
import {
  BESTBUY_CACHE_TTL_MS,
  BESTBUY_LINK_TTL_MS,
  isBestBuyCacheExpired,
  isBestBuyLinkExpired,
} from '@/lib/bestbuy-terms';
import {
  isMerchantPriceSource,
  priceSourceForProvider,
} from '@/lib/verification/price-source';
import {
  assessVerificationReadiness,
  type VerificationGateInput,
} from '@/lib/verification/verification-gate';
import {
  createImportRun,
  deriveIdempotencyKey,
  finalizeImportRun,
  recordRowOutcome,
} from '@/lib/import-audit';

const NOW = new Date('2026-11-22T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function validGateInput(): VerificationGateInput {
  return {
    name: 'Samsung Galaxy S24 Ultra 256GB (Unlocked) - Titanium Black',
    brand: 'Samsung',
    modelNumber: 'SM-S928UZKAXAA',
    gtin: '036000291452',
    source: 'merchant-feed',
    retailerSlug: 'bestbuy',
    url: 'https://www.bestbuy.com/site/samsung-galaxy-s24-ultra/6413523.p?skuId=6413523',
    sku: '6413523',
    price: 1199.99,
    priceObservedAt: new Date(NOW.getTime() - HOUR).toISOString(),
    currency: 'USD',
    verifiedAt: NOW.toISOString(),
    imageUrl:
      'https://pisces.bbystatic.com/image2/BestBuy_US/images/products/6413/6413523_sd.jpg',
  };
}

// ---------------------------------------------------------------------------
// Best Buy terms (72h cache / 7-day links)
// ---------------------------------------------------------------------------

describe('Best Buy terms — cache and link expiry', () => {
  it('exposes the terms limits (72h cache, 7-day links)', () => {
    expect(BESTBUY_CACHE_TTL_MS).toBe(72 * HOUR);
    expect(BESTBUY_LINK_TTL_MS).toBe(7 * DAY);
  });

  it('a response fetched 1 hour ago is still cacheable', () => {
    expect(isBestBuyCacheExpired(new Date(NOW.getTime() - HOUR), NOW)).toBe(false);
  });

  it('a response fetched 73 hours ago is past the 72-hour cache limit', () => {
    expect(isBestBuyCacheExpired(new Date(NOW.getTime() - 73 * HOUR), NOW)).toBe(true);
  });

  it('a response with no usable fetch time is treated as expired, never fresh', () => {
    expect(isBestBuyCacheExpired(null, NOW)).toBe(true);
    expect(isBestBuyCacheExpired('not-a-date', NOW)).toBe(true);
  });

  it('a link fetched 6 days ago is still usable', () => {
    expect(isBestBuyLinkExpired(new Date(NOW.getTime() - 6 * DAY), NOW)).toBe(false);
  });

  it('a link fetched 8 days ago is past the 7-day limit', () => {
    expect(isBestBuyLinkExpired(new Date(NOW.getTime() - 8 * DAY), NOW)).toBe(true);
  });

  it('a link with no usable fetch time is treated as expired', () => {
    expect(isBestBuyLinkExpired(null, NOW)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Price-source mapping
// ---------------------------------------------------------------------------

describe('priceSourceForProvider — DB-legal source per provider', () => {
  it('maps eBay to ebay-browse-api', () => {
    expect(priceSourceForProvider('ebay')).toBe('ebay-browse-api');
  });

  it('maps Best Buy, Walmart and CJ to merchant-feed (enum extension is migration-gated)', () => {
    expect(priceSourceForProvider('bestbuy')).toBe('merchant-feed');
    expect(priceSourceForProvider('best-buy')).toBe('merchant-feed');
    expect(priceSourceForProvider('walmart')).toBe('merchant-feed');
    expect(priceSourceForProvider('cj')).toBe('merchant-feed');
  });

  it('maps manual intake to manual-intake', () => {
    expect(priceSourceForProvider('manual')).toBe('manual-intake');
  });

  it('returns null for an unknown provider (never invents a source)', () => {
    expect(priceSourceForProvider('acme')).toBeNull();
    expect(priceSourceForProvider(null)).toBeNull();
  });

  it('isMerchantPriceSource distinguishes merchant sources from manual intake', () => {
    expect(isMerchantPriceSource('merchant-feed')).toBe(true);
    expect(isMerchantPriceSource('ebay-browse-api')).toBe(true);
    expect(isMerchantPriceSource('manual-intake')).toBe(false);
    expect(isMerchantPriceSource(null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Verification gate (9 legs)
// ---------------------------------------------------------------------------

describe('assessVerificationReadiness — the 9-point write-path gate', () => {
  it('a fully verified product is ready with no missing legs and no warnings', () => {
    const result = assessVerificationReadiness(validGateInput(), NOW);
    expect(result.ready).toBe(true);
    expect(result.missingLegs).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.legs).toHaveLength(9);
  });

  it('manual-intake source fails the merchant-listing leg', () => {
    const result = assessVerificationReadiness(
      { ...validGateInput(), source: 'manual-intake' },
      NOW
    );
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('merchant-listing');
  });

  it('an off-host URL fails the product-URL leg', () => {
    const result = assessVerificationReadiness(
      { ...validGateInput(), url: 'https://www.amazon.com/dp/B012345678' },
      NOW
    );
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('product-url');
  });

  it('a search-page URL fails the product-URL leg', () => {
    const result = assessVerificationReadiness(
      {
        ...validGateInput(),
        url: 'https://www.bestbuy.com/site/searchpage.jsp?st=galaxy',
      },
      NOW
    );
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('product-url');
  });

  it('a non-numeric Best Buy SKU fails the merchant-SKU leg', () => {
    const result = assessVerificationReadiness({ ...validGateInput(), sku: 'SKU-123' }, NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('merchant-sku');
  });

  it('a stale price fails the current-price leg', () => {
    const result = assessVerificationReadiness(
      {
        ...validGateInput(),
        priceObservedAt: new Date(NOW.getTime() - 10 * DAY).toISOString(),
      },
      NOW
    );
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('current-price');
  });

  it('a price with no observation time is not a current price', () => {
    const result = assessVerificationReadiness(
      { ...validGateInput(), priceObservedAt: null },
      NOW
    );
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('current-price');
  });

  it('a zero price fails the current-price leg', () => {
    const result = assessVerificationReadiness({ ...validGateInput(), price: 0 }, NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('current-price');
  });

  it('the XXX currency fails the currency leg', () => {
    const result = assessVerificationReadiness({ ...validGateInput(), currency: 'XXX' }, NOW);
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('currency');
  });

  it('a verification timestamp in the future fails its leg', () => {
    const result = assessVerificationReadiness(
      {
        ...validGateInput(),
        verifiedAt: new Date(NOW.getTime() + HOUR).toISOString(),
      },
      NOW
    );
    expect(result.ready).toBe(false);
    expect(result.missingLegs).toContain('verification-timestamp');
  });

  it('no image is a warning, not a blocker', () => {
    const result = assessVerificationReadiness({ ...validGateInput(), imageUrl: null }, NOW);
    expect(result.ready).toBe(true);
    expect(result.warnings).toContain('image');
  });

  it('no GTIN and no model number is a warning, not a blocker', () => {
    const result = assessVerificationReadiness(
      { ...validGateInput(), gtin: null, modelNumber: null },
      NOW
    );
    expect(result.ready).toBe(true);
    expect(result.warnings).toContain('model-or-gtin');
  });

  it('a valid GTIN satisfies the model-or-GTIN leg without a model number', () => {
    const result = assessVerificationReadiness({ ...validGateInput(), modelNumber: null }, NOW);
    expect(result.ready).toBe(true);
    expect(result.warnings).not.toContain('model-or-gtin');
  });
});

// ---------------------------------------------------------------------------
// Import audit-log record
// ---------------------------------------------------------------------------

describe('import audit-log record — pure functions', () => {
  it('the idempotency key is deterministic per (source, file, date)', () => {
    const key = deriveIdempotencyKey('cj-feed', 'DHGate-shopping-20261122.zip', '2026-11-22');
    expect(key).toBe('cj-feed:DHGate-shopping-20261122.zip:2026-11-22');
    expect(deriveIdempotencyKey('cj-feed', 'DHGate-shopping-20261122.zip', '2026-11-22')).toBe(
      key
    );
    expect(deriveIdempotencyKey('cj-feed', 'DHGate-shopping-20261121.zip', '2026-11-21')).not.toBe(
      key
    );
  });

  it('createImportRun starts a running record with zero totals', () => {
    const run = createImportRun('cj-feed', 'DHGate-shopping-20261122.zip', '2026-11-22', NOW);
    expect(run.status).toBe('running');
    expect(run.finishedAt).toBeNull();
    expect(run.totals).toEqual({ total: 0, accepted: 0, rejected: 0, skipped: 0 });
    expect(run.errors).toEqual([]);
    expect(run.idempotencyKey).toBe('cj-feed:DHGate-shopping-20261122.zip:2026-11-22');
    expect(run.runId).toMatch(/^cj-feed-20261122-/);
  });

  it('recordRowOutcome counts totals and records failures without mutating the input', () => {
    const run = createImportRun('cj-feed', 'DHGate-shopping-20261122.zip', '2026-11-22', NOW);
    const afterAccept = recordRowOutcome(run, 'accepted', 0);
    expect(afterAccept.totals).toEqual({ total: 1, accepted: 1, rejected: 0, skipped: 0 });
    expect(run.totals.total).toBe(0);

    const afterReject = recordRowOutcome(
      afterAccept,
      'rejected',
      1,
      'price is not a number',
      'DHG-1'
    );
    expect(afterReject.totals).toEqual({ total: 2, accepted: 1, rejected: 1, skipped: 0 });
    expect(afterReject.errors).toEqual([
      { rowIndex: 1, externalId: 'DHG-1', reason: 'price is not a number' },
    ]);

    const afterSkip = recordRowOutcome(afterReject, 'skipped', 2, 'duplicate GTIN in batch');
    expect(afterSkip.totals).toEqual({ total: 3, accepted: 1, rejected: 1, skipped: 1 });
    expect(afterSkip.errors).toHaveLength(2);
    expect(afterSkip.errors[1]).toEqual({ rowIndex: 2, reason: 'duplicate GTIN in batch' });
  });

  it('finalizeImportRun closes the run with a status and finish time', () => {
    const run = createImportRun('cj-feed', 'DHGate-shopping-20261122.zip', '2026-11-22', NOW);
    const done = finalizeImportRun(run, 'completed', new Date(NOW.getTime() + HOUR));
    expect(done.status).toBe('completed');
    expect(done.finishedAt).toBe(new Date(NOW.getTime() + HOUR).toISOString());
    expect(run.status).toBe('running');
  });
});
