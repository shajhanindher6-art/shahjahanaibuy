/**
 * Overnight B3 (L-1 + M-8) — public API key scopes are enforced
 * per route, and the wrong "merchant passes manage:products"
 * comment is corrected.
 *
 * L-1: the three public list routes each require their own
 * scope — products → 'products:read', prices → 'prices:read',
 * deals → 'deals:read' (API_KEY_SCOPES in
 * lib/api-keys-format.ts, migration 032). Anonymous access (no
 * key) is unchanged; a presented key without the route's scope
 * is denied (403), never silently treated as anonymous; a key
 * with no scopes grants nothing; an invalid key is still 401.
 *
 * The routes run for real with only the key validation, the
 * quota check, the server client, and the data services mocked.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';

const scopeState = vi.hoisted(() => ({
  // What validateApiKey returns for the presented key in this
  // test: null = invalid key, otherwise the validated key info.
  validated: null as { userId: string; keyPrefix: string; scopes: string[] } | null,
}));

vi.mock('@/lib/api-keys', () => ({
  extractApiKey: (headers: Headers) => {
    const value = headers.get('x-api-key')?.trim();
    return value ? value : null;
  },
  validateApiKey: async () => scopeState.validated,
}));

vi.mock('@/lib/api-quota', () => ({
  enforceApiQuota: async () => null,
}));

const priceRows = [{ price: 10, recorded_at: '2026-11-24T00:00:00.000Z' }];

vi.mock('@/lib/supabase/server', () => ({
  // NOTE: the chain must NOT be thenable — an async factory that
  // returns a thenable gets unwrapped by `await`, so only the
  // terminal `.limit()` returns a real promise.
  createSupabaseServerClient: async () => {
    const chain: Record<string, unknown> = {};
    for (const method of ['from', 'select', 'eq', 'order']) {
      chain[method] = (..._args: unknown[]) => chain;
    }
    chain.limit = (..._args: unknown[]) =>
      Promise.resolve({ data: priceRows, error: null });
    return chain;
  },
}));

vi.mock('@/services/products', () => ({
  getProducts: async () => ({
    products: [],
    page: 1,
    pageSize: 20,
    total: 0,
    totalPages: 0,
  }),
  getProductBySlug: async () => null,
}));

vi.mock('@/services/commerce', () => ({
  getDeals: async () => [],
}));

import { GET as getProductsRoute } from '@/app/api/v1/public/products/route';
import { GET as getPricesRoute } from '@/app/api/v1/public/prices/route';
import { GET as getDealsRoute } from '@/app/api/v1/public/deals/route';

let ipCounter = 0;
function publicRequest(path: string, apiKey?: string) {
  ipCounter += 1;
  const headers: Record<string, string> = { 'x-real-ip': `203.0.113.${ipCounter}` };
  if (apiKey !== undefined) headers['x-api-key'] = apiKey;
  return new NextRequest(`http://localhost${path}`, { headers });
}

const VALID_KEY = 'sbk_live_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function keyWith(scopes: string[]) {
  return { userId: 'user-1', keyPrefix: 'sbk_live_aaaaaaaa', scopes };
}

beforeEach(() => {
  scopeState.validated = null;
});

describe('public API key scopes (B3 L-1)', () => {
  it('products: a key with products:read is allowed', async () => {
    scopeState.validated = keyWith(['products:read']);
    const res = await getProductsRoute(publicRequest('/api/v1/public/products', VALID_KEY));
    expect(res.status).toBe(200);
  });

  it('products: a key with only prices:read is denied (403)', async () => {
    scopeState.validated = keyWith(['prices:read']);
    const res = await getProductsRoute(publicRequest('/api/v1/public/products', VALID_KEY));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('products:read');
  });

  it('products: a key with no scopes grants nothing (403)', async () => {
    scopeState.validated = keyWith([]);
    const res = await getProductsRoute(publicRequest('/api/v1/public/products', VALID_KEY));
    expect(res.status).toBe(403);
  });

  it('products: anonymous access (no key) is unchanged (200)', async () => {
    const res = await getProductsRoute(publicRequest('/api/v1/public/products'));
    expect(res.status).toBe(200);
  });

  it('products: an invalid presented key is still 401', async () => {
    scopeState.validated = null;
    const res = await getProductsRoute(publicRequest('/api/v1/public/products', VALID_KEY));
    expect(res.status).toBe(401);
  });

  it('prices: a key with prices:read is allowed', async () => {
    scopeState.validated = keyWith(['prices:read']);
    const res = await getPricesRoute(
      publicRequest('/api/v1/public/prices?product_id=00000000-0000-0000-0000-000000000001', VALID_KEY)
    );
    expect(res.status).toBe(200);
  });

  it('prices: a key with only deals:read is denied (403)', async () => {
    scopeState.validated = keyWith(['deals:read']);
    const res = await getPricesRoute(
      publicRequest('/api/v1/public/prices?product_id=00000000-0000-0000-0000-000000000001', VALID_KEY)
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('prices:read');
  });

  it('prices: anonymous access (no key) is unchanged (200)', async () => {
    const res = await getPricesRoute(
      publicRequest('/api/v1/public/prices?product_id=00000000-0000-0000-0000-000000000001')
    );
    expect(res.status).toBe(200);
  });

  it('deals: a key with deals:read is allowed', async () => {
    scopeState.validated = keyWith(['deals:read']);
    const res = await getDealsRoute(publicRequest('/api/v1/public/deals', VALID_KEY));
    expect(res.status).toBe(200);
  });

  it('deals: a key with only products:read is denied (403)', async () => {
    scopeState.validated = keyWith(['products:read']);
    const res = await getDealsRoute(publicRequest('/api/v1/public/deals', VALID_KEY));
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('deals:read');
  });

  it('deals: anonymous access (no key) is unchanged (200)', async () => {
    const res = await getDealsRoute(publicRequest('/api/v1/public/deals'));
    expect(res.status).toBe(200);
  });

  it('each route enforces its own scope, not another route’s', () => {
    const products = readFileSync(
      `${process.cwd()}/app/api/v1/public/products/route.ts`,
      'utf8'
    );
    const prices = readFileSync(
      `${process.cwd()}/app/api/v1/public/prices/route.ts`,
      'utf8'
    );
    const deals = readFileSync(
      `${process.cwd()}/app/api/v1/public/deals/route.ts`,
      'utf8'
    );
    expect(products).toContain("keyInfo.scopes.includes('products:read')");
    expect(prices).toContain("keyInfo.scopes.includes('prices:read')");
    expect(deals).toContain("keyInfo.scopes.includes('deals:read')");
  });
});

describe('admin products guard comment (B3 M-8)', () => {
  it('no longer claims the merchant role passes manage:products', () => {
    const route = readFileSync(
      `${process.cwd()}/app/api/v1/admin/products/[id]/route.ts`,
      'utf8'
    );
    const perms = readFileSync(
      `${process.cwd()}/lib/admin-permissions.ts`,
      'utf8'
    );
    expect(route).not.toContain('the merchant role passes');
    expect(route).not.toContain('a merchant passes');
    expect(perms).not.toContain('a merchant passes');
    expect(perms).not.toContain('the merchant role passes');
    // The correction itself is pinned: requireAdmin runs first.
    expect(route).toContain('requireAdmin');
    expect(perms).toContain('requireAdmin runs first');
  });

  it('requirePermission itself is not restructured (still calls requireAdmin first)', () => {
    const perms = readFileSync(
      `${process.cwd()}/lib/admin-permissions.ts`,
      'utf8'
    );
    expect(perms).toContain('const auth = await requireAdmin(request);');
    expect(perms).toContain("if ('error' in auth) return auth;");
  });
});
