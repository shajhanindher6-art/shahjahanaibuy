/**
 * Cycle 4 (M-97) — affiliate-link checker.
 *
 * HEAD-checks live merchant_products URLs and reports dead ones.
 * SSRF-guarded: only http(s) merchant-allowlist hosts are ever
 * fetched; anything else is reported 'skipped' without a probe.
 * A network error is 'error', never silently alive or dead.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  checkAffiliateLinkUrl,
  checkAffiliateLinks,
} from '@/services/affiliate-link-checker';

const KNOWN_HOSTS = new Set(['www.amazon.com', 'amazon.com', 'www.ebay.com']);

function mockFetch(
  impl: (url: string) => { status: number } | Error
): typeof fetch {
  const fn = vi.fn(async (url: string | URL | Request) => {
    const out = impl(String(url));
    if (out instanceof Error) throw out;
    return { status: out.status } as Response;
  });
  return fn as unknown as typeof fetch;
}

describe('checkAffiliateLinkUrl', () => {
  it('reports a 200 as alive with its status', async () => {
    const fetchFn = mockFetch(() => ({ status: 200 }));
    const result = await checkAffiliateLinkUrl(
      'https://www.amazon.com/s?k=x',
      'prod-1',
      fetchFn,
      KNOWN_HOSTS
    );
    expect(result).toEqual({
      url: 'https://www.amazon.com/s?k=x',
      productId: 'prod-1',
      status: 'alive',
      httpStatus: 200,
      error: null,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('reports a 404 as dead, never alive', async () => {
    const fetchFn = mockFetch(() => ({ status: 404 }));
    const result = await checkAffiliateLinkUrl(
      'https://www.amazon.com/s?k=gone',
      null,
      fetchFn,
      KNOWN_HOSTS
    );
    expect(result.status).toBe('dead');
    expect(result.httpStatus).toBe(404);
    expect(result.error).toBe('HTTP 404');
  });

  it('reports a 500 as dead (the merchant page is gone for shoppers too)', async () => {
    const fetchFn = mockFetch(() => ({ status: 500 }));
    const result = await checkAffiliateLinkUrl(
      'https://www.ebay.com/itm/1',
      null,
      fetchFn,
      KNOWN_HOSTS
    );
    expect(result.status).toBe('dead');
    expect(result.httpStatus).toBe(500);
  });

  it('reports a network failure as error, not dead', async () => {
    const fetchFn = mockFetch(() => new Error('fetch failed'));
    const result = await checkAffiliateLinkUrl(
      'https://www.amazon.com/s?k=x',
      null,
      fetchFn,
      KNOWN_HOSTS
    );
    expect(result.status).toBe('error');
    expect(result.httpStatus).toBeNull();
  });

  it('never fetches an unlisted host — SSRF guard (skipped, no probe)', async () => {
    const fetchFn = mockFetch(() => ({ status: 200 }));
    const result = await checkAffiliateLinkUrl(
      'https://internal.example.com/admin',
      null,
      fetchFn,
      KNOWN_HOSTS
    );
    expect(result.status).toBe('skipped');
    expect(result.error).toMatch(/not a trackable merchant host/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('never fetches a non-http(s) URL', async () => {
    const fetchFn = mockFetch(() => ({ status: 200 }));
    const result = await checkAffiliateLinkUrl(
      'ftp://www.amazon.com/file',
      null,
      fetchFn,
      KNOWN_HOSTS
    );
    expect(result.status).toBe('skipped');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('never fetches an invalid URL', async () => {
    const fetchFn = mockFetch(() => ({ status: 200 }));
    const result = await checkAffiliateLinkUrl('not a url', null, fetchFn, KNOWN_HOSTS);
    expect(result.status).toBe('skipped');
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('checkAffiliateLinks', () => {
  function fakeClient(
    rows: Array<{ product_id: string | null; url: string | null }>
  ) {
    return {
      from: (_table: string) => ({
        select: (_cols: string) => ({
          not: (_col: string, _op: string, _v: unknown) => ({
            is: (_col: string, _v: unknown) => ({
              order: (_col: string, _opts: unknown) => ({
                limit: async (_n: number) => ({ data: rows, error: null }),
              }),
            }),
          }),
        }),
      }),
    };
  }

  it('checks distinct URLs once and counts alive/dead/errored', async () => {
    const fetchFn = mockFetch((url) => {
      if (url.includes('gone')) return { status: 404 };
      if (url.includes('flaky')) return new Error('fetch failed');
      return { status: 200 };
    });
    const summary = await checkAffiliateLinks(
      fakeClient([
        { product_id: 'p1', url: 'https://www.amazon.com/s?k=a' },
        { product_id: 'p2', url: 'https://www.amazon.com/s?k=gone' },
        { product_id: 'p3', url: 'https://www.amazon.com/s?k=flaky' },
        // Same URL twice (two products) is checked once.
        { product_id: 'p4', url: 'https://www.amazon.com/s?k=a' },
        { product_id: 'p5', url: null },
      ]) as never,
      { fetchFn }
    );
    expect(summary.checked).toBe(3);
    expect(summary.alive).toBe(1);
    expect(summary.dead).toBe(1);
    expect(summary.errored).toBe(1);
    expect(summary.skipped).toBe(0);
    expect(summary.results.find((r) => r.url.includes('gone'))?.status).toBe('dead');
  });

  it('returns an honest empty summary when the table read fails', async () => {
    const failing = {
      from: (_table: string) => ({
        select: (_cols: string) => ({
          not: () => ({
            is: () => ({
              order: () => ({
                limit: async () => ({
                  data: null,
                  error: { code: '42P01', message: 'relation does not exist' },
                }),
              }),
            }),
          }),
        }),
      }),
    };
    const summary = await checkAffiliateLinks(failing as never, {
      fetchFn: mockFetch(() => ({ status: 200 })),
    });
    expect(summary.checked).toBe(0);
    expect(summary.results).toEqual([]);
  });
});
