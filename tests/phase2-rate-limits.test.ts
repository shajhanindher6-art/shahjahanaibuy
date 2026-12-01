/**
 * Phase 2 — rate-limit errors are non-retryable (G13).
 *
 * Before this change a Best Buy 403 (over-limit), a Walmart 429
 * and an eBay 429 all became ProviderFetchError, which the call
 * guard retried up to 3 times — burning 2 extra calls against a
 * limit that was already hit. Now they become
 * ProviderRateLimitedError, which the guard never retries.
 *
 * Mocked fetch only, never a live key: all credentials below are
 * fake test values, and no test here touches the network.
 */
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BestBuyProvider,
  resetBestBuyThrottleForTests,
} from '@/services/providers/bestbuy-provider';
import {
  WalmartProvider,
  resetWalmartThrottleForTests,
} from '@/services/providers/walmart-provider';
import { EbayProvider } from '@/services/providers/ebay-provider';
import { resetEbayTokenCacheForTests } from '@/services/ebay-browse';
import {
  ProviderFetchError,
  ProviderRateLimitedError,
  isNonRetryableProviderError,
} from '@/services/providers/errors';
import { callProviderSearch } from '@/services/providers/call-guard';
import type { DataProvider } from '@/services/providers/types';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('ProviderRateLimitedError — error taxonomy', () => {
  it('carries the PROVIDER_RATE_LIMITED code and is non-retryable', () => {
    const err = new ProviderRateLimitedError('ebay', 'eBay search rate-limited');
    expect(err.code).toBe('PROVIDER_RATE_LIMITED');
    expect(err.providerKey).toBe('ebay');
    expect(isNonRetryableProviderError(err)).toBe(true);
  });

  it('a plain fetch error stays retryable', () => {
    expect(isNonRetryableProviderError(new ProviderFetchError('ebay', 'boom'))).toBe(false);
  });
});

describe('Best Buy — 403 becomes rate-limited (never retried)', () => {
  beforeEach(() => {
    process.env.BESTBUY_API_KEY = 'bb-test-key-000';
    resetBestBuyThrottleForTests();
  });

  afterEach(() => {
    delete process.env.BESTBUY_API_KEY;
  });

  it('search rejects with ProviderRateLimitedError on HTTP 403', async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response('Forbidden', { status: 403 }));
    const provider = new BestBuyProvider({ fetchFn: fetchMock as unknown as typeof fetch });
    await expect(provider.search({ query: 'Galaxy' })).rejects.toBeInstanceOf(
      ProviderRateLimitedError
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

const { privateKey: WM_TEST_PRIVATE_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('Walmart — 429 becomes rate-limited (never retried)', () => {
  beforeEach(() => {
    process.env.WALMART_CONSUMER_ID = 'walmart-test-consumer-000';
    process.env.WALMART_PRIVATE_KEY = WM_TEST_PRIVATE_KEY;
    resetWalmartThrottleForTests();
  });

  afterEach(() => {
    delete process.env.WALMART_CONSUMER_ID;
    delete process.env.WALMART_PRIVATE_KEY;
  });

  it('search rejects with ProviderRateLimitedError on HTTP 429', async () => {
    const fetchFn = vi.fn(async () => new Response('Too Many Requests', { status: 429 }));
    const provider = new WalmartProvider({ fetchFn: fetchFn as unknown as typeof fetch });
    await expect(provider.search({ query: 'Galaxy' })).rejects.toBeInstanceOf(
      ProviderRateLimitedError
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

const TOKEN_BODY = { access_token: 'ebay-test-token-000', expires_in: 7200 };

describe('eBay — 429 becomes rate-limited (never retried)', () => {
  beforeEach(() => {
    process.env.EBAY_CLIENT_ID = 'ebay-test-client-id';
    process.env.EBAY_CLIENT_SECRET = 'ebay-test-client-secret';
    resetEbayTokenCacheForTests();
  });

  afterEach(() => {
    delete process.env.EBAY_CLIENT_ID;
    delete process.env.EBAY_CLIENT_SECRET;
    resetEbayTokenCacheForTests();
  });

  it('search rejects with ProviderRateLimitedError when Browse answers 429', async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('oauth2/token')) return jsonResponse(TOKEN_BODY);
      if (url.includes('item_summary/search')) {
        return new Response('Too Many Requests', { status: 429 });
      }
      return new Response('Not found', { status: 404 });
    });
    const provider = new EbayProvider({ fetchFn: fetchFn as unknown as typeof fetch });
    await expect(provider.search({ query: 'MacBook' })).rejects.toBeInstanceOf(
      ProviderRateLimitedError
    );
  });
});

describe('call guard — rate-limited errors are attempted exactly once', () => {
  function fakeProvider(searchFn: () => Promise<[]>): DataProvider {
    return {
      key: 'test-fake',
      name: 'Test Fake',
      category: 'official_api',
      isAvailable: () => true,
      getNotConfiguredReason: () => null,
      search: searchFn,
      fetch: async () => null,
    };
  }

  it('a rate-limited error is thrown after one attempt, never retried', async () => {
    let calls = 0;
    const provider = fakeProvider(async () => {
      calls++;
      throw new ProviderRateLimitedError('test-fake', 'rate-limited');
    });
    await expect(
      callProviderSearch(provider, { query: 'x' }, { skipBudget: true, skipBreaker: true })
    ).rejects.toBeInstanceOf(ProviderRateLimitedError);
    expect(calls).toBe(1);
  });

  it('a transient fetch error is still retried up to 3 attempts', async () => {
    let calls = 0;
    const provider = fakeProvider(async () => {
      calls++;
      if (calls < 3) throw new ProviderFetchError('test-fake', 'transient boom');
      return [];
    });
    const results = await callProviderSearch(
      provider,
      { query: 'x' },
      { skipBudget: true, skipBreaker: true }
    );
    expect(results).toEqual([]);
    expect(calls).toBe(3);
  });
});
