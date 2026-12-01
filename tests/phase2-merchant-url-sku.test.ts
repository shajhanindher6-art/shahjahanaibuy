/**
 * Phase 2 — merchant product-page URL + merchant SKU validation
 * (lib/verification/merchant-url.ts, lib/verification/merchant-sku.ts).
 *
 * Pure functions, no network, no DB. Covers the Phase 1 defect:
 * all 20 live merchant rows carry search-page URLs and no gate
 * distinguished them from product pages; and the "real merchant
 * SKU" leg of the verification standard had no validator at all.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  validateMerchantUrl,
  probeMerchantUrlLiveness,
} from '@/lib/verification/merchant-url';
import { validateMerchantSku } from '@/lib/verification/merchant-sku';

describe('validateMerchantUrl — Best Buy', () => {
  it('accepts a Best Buy product page URL', () => {
    const result = validateMerchantUrl(
      'bestbuy',
      'https://www.bestbuy.com/site/samsung-galaxy-s24-ultra/6413523.p?skuId=6413523'
    );
    expect(result).toEqual({ valid: true, reason: null, ruleApplied: true });
  });

  it('accepts the bare bestbuy.com host (no www)', () => {
    expect(validateMerchantUrl('bestbuy', 'https://bestbuy.com/site/x/123.p').valid).toBe(true);
  });

  it('rejects a Best Buy search page URL', () => {
    const result = validateMerchantUrl(
      'bestbuy',
      'https://www.bestbuy.com/site/searchpage.jsp?st=macbook'
    );
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('search');
    expect(result.ruleApplied).toBe(true);
  });

  it('rejects a URL on another merchant host', () => {
    const result = validateMerchantUrl('bestbuy', 'https://www.amazon.com/dp/B012345678');
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('amazon.com');
  });

  it('rejects a lookalike suffix host (bestbuy.com.evil.com)', () => {
    const result = validateMerchantUrl('bestbuy', 'https://bestbuy.com.evil.com/site/x/1.p');
    expect(result.valid).toBe(false);
  });

  it('rejects a non-http(s) URL', () => {
    expect(validateMerchantUrl('bestbuy', 'ftp://www.bestbuy.com/site/x/1.p').valid).toBe(false);
  });

  it('rejects an unparseable URL', () => {
    expect(validateMerchantUrl('bestbuy', 'not a url').valid).toBe(false);
  });

  it('accepts the "best-buy" spelling of the retailer slug', () => {
    expect(
      validateMerchantUrl('best-buy', 'https://www.bestbuy.com/site/x/1.p').valid
    ).toBe(true);
  });
});

describe('validateMerchantUrl — eBay', () => {
  it('accepts an eBay item URL', () => {
    expect(validateMerchantUrl('ebay', 'https://www.ebay.com/itm/1').valid).toBe(true);
  });

  it('rejects an eBay search URL (/sch/)', () => {
    const result = validateMerchantUrl('ebay', 'https://www.ebay.com/sch/i.html?_nkw=macbook');
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('search');
  });

  it('rejects a URL on another merchant host', () => {
    expect(validateMerchantUrl('ebay', 'https://www.walmart.com/ip/x/1').valid).toBe(false);
  });
});

describe('validateMerchantUrl — Walmart', () => {
  it('accepts a Walmart product page URL', () => {
    expect(
      validateMerchantUrl('walmart', 'https://www.walmart.com/ip/test-item/123456789').valid
    ).toBe(true);
  });

  it('rejects a Walmart search URL', () => {
    const result = validateMerchantUrl('walmart', 'https://www.walmart.com/search?q=macbook');
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('search');
  });
});

describe('validateMerchantUrl — unknown retailer', () => {
  it('passes vacuously with ruleApplied false (no invented rule)', () => {
    expect(validateMerchantUrl('acme', 'https://www.acme.example/p/1')).toEqual({
      valid: true,
      reason: null,
      ruleApplied: false,
    });
  });
});

describe('validateMerchantSku — numeric-SKU retailers', () => {
  it('accepts a numeric Best Buy SKU', () => {
    expect(validateMerchantSku('bestbuy', '6413523')).toEqual({
      valid: true,
      reason: null,
      ruleApplied: true,
    });
  });

  it('accepts a numeric Walmart item id (string or number)', () => {
    expect(validateMerchantSku('walmart', '123456789').valid).toBe(true);
    expect(validateMerchantSku('walmart', 123456789).valid).toBe(true);
  });

  it('rejects a non-numeric Best Buy SKU', () => {
    const result = validateMerchantSku('bestbuy', 'SKU-123');
    expect(result.valid).toBe(false);
    expect(result.reason).toContain('numeric');
  });

  it('rejects a non-numeric Walmart item id', () => {
    expect(validateMerchantSku('walmart', 'WM-1').valid).toBe(false);
  });

  it('rejects an empty SKU for any retailer', () => {
    expect(validateMerchantSku('bestbuy', '').valid).toBe(false);
    expect(validateMerchantSku('bestbuy', null).valid).toBe(false);
  });
});

describe('validateMerchantSku — no-format retailers', () => {
  it('accepts an eBay item id of any shape (no public format rule)', () => {
    expect(validateMerchantSku('ebay', 'v1|1|0').valid).toBe(true);
    expect(validateMerchantSku('ebay', '123456789012').valid).toBe(true);
  });

  it('accepts a CJ feed id (not a SKU — non-empty is the only rule)', () => {
    expect(validateMerchantSku('cj', 'DHG-987654').valid).toBe(true);
  });

  it('rejects an empty eBay item id', () => {
    expect(validateMerchantSku('ebay', '').valid).toBe(false);
  });
});

describe('validateMerchantSku — unknown retailer', () => {
  it('passes vacuously with ruleApplied false (no invented rule)', () => {
    expect(validateMerchantSku('acme', 'anything')).toEqual({
      valid: true,
      reason: null,
      ruleApplied: false,
    });
  });
});

// ---------------------------------------------------------------------------
// Cycle 3 (M-57) — liveness probe: HEAD request, SSRF-guarded, best-effort.
// ---------------------------------------------------------------------------

describe('probeMerchantUrlLiveness', () => {
  const ebayItem = 'https://www.ebay.com/itm/ebay-1';

  function fetchWith(status: number) {
    return vi.fn(async () => ({ status }) as Response);
  }

  it("reports 'live' when the merchant answers 2xx", async () => {
    let seenInit: RequestInit | undefined;
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      seenInit = init;
      return { status: 200 } as Response;
    });
    const result = await probeMerchantUrlLiveness('ebay', ebayItem, {
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(result.status).toBe('live');
    expect(result.httpStatus).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(seenInit).toMatchObject({ method: 'HEAD' });
  });

  it("reports 'live' on a 3xx (redirects followed)", async () => {
    const result = await probeMerchantUrlLiveness('ebay', ebayItem, {
      fetchFn: fetchWith(301),
    });
    expect(result.status).toBe('live');
    expect(result.httpStatus).toBe(301);
  });

  it("reports 'dead' on 404 and 410 only", async () => {
    for (const status of [404, 410]) {
      const result = await probeMerchantUrlLiveness('ebay', ebayItem, {
        fetchFn: fetchWith(status),
      });
      expect(result.status).toBe('dead');
      expect(result.httpStatus).toBe(status);
    }
  });

  it("reports 'unverified' (never 'dead') on a bot-wall / rate-limit / server error", async () => {
    for (const status of [403, 429, 500, 503]) {
      const result = await probeMerchantUrlLiveness('ebay', ebayItem, {
        fetchFn: fetchWith(status),
      });
      expect(result.status).toBe('unverified');
      expect(result.httpStatus).toBeUndefined();
    }
  });

  it("reports 'unverified' when the request throws (network error)", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('socket hang up');
    });
    const result = await probeMerchantUrlLiveness('ebay', ebayItem, { fetchFn });
    expect(result.status).toBe('unverified');
  });

  it('never probes a URL that fails the host floor check, and never fetches another host', async () => {
    const fetchFn = vi.fn(async () => ({ status: 200 }) as Response);
    const result = await probeMerchantUrlLiveness(
      'ebay',
      'https://www.walmart.com/ip/x/1',
      { fetchFn }
    );
    expect(result.status).toBe('unverified');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('never probes an unknown retailer (no host rule to guard the fetch)', async () => {
    const fetchFn = vi.fn(async () => ({ status: 200 }) as Response);
    const result = await probeMerchantUrlLiveness('acme', 'https://www.acme.example/p/1', {
      fetchFn,
    });
    expect(result.status).toBe('unverified');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('never fetches localhost or private-IP-literal hosts (SSRF guard)', async () => {
    const fetchFn = vi.fn(async () => ({ status: 200 }) as Response);
    // bestbuy.com.evil.com fails the floor check; a localhost URL
    // on a mapped host is rejected by the probe guard itself.
    for (const url of [
      'https://localhost:8443/p/1',
      'https://192.168.1.10/p/1',
      'https://10.0.0.5/p/1',
    ]) {
      const result = await probeMerchantUrlLiveness('bestbuy', url, { fetchFn });
      expect(result.status).toBe('unverified');
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("reports 'unverified' on timeout instead of hanging the preview", async () => {
    const fetchFn = vi.fn(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          init?.signal?.addEventListener('abort', () => reject(err));
        })
    );
    const result = await probeMerchantUrlLiveness('ebay', ebayItem, {
      fetchFn: fetchFn as unknown as typeof fetch,
      timeoutMs: 10,
    });
    expect(result.status).toBe('unverified');
    expect(result.detail).toContain('timed out');
  });
});
