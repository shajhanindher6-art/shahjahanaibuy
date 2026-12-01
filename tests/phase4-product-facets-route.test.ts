/**
 * Phase 4 (Audit 4, P5) — GET /api/v1/products/facets route.
 *
 * Mocks the facets service at the module boundary (same pattern
 * as tests/phase4-g1-refresh-route-wiring.test.ts). The service
 * itself is tested in tests/phase4-product-facets.test.ts.
 */

// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { ProductFacets } from '@/services/product-facets';

const routeMocks = vi.hoisted(() => ({
  facets: vi.fn() as unknown as (...args: unknown[]) => Promise<ProductFacets>,
  supabase: {} as Record<string, unknown>,
}));

vi.mock('@/services/product-facets', () => ({
  getProductFacets: (...args: unknown[]) => routeMocks.facets(...args),
}));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => routeMocks.supabase,
}));
vi.mock('@/lib/api/middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/middleware')>();
  return { ...actual, rateLimitResponse: async () => null };
});

import { GET } from '@/app/api/v1/products/facets/route';

function facetsRequest() {
  return new NextRequest('http://localhost/api/v1/products/facets');
}

describe('GET /api/v1/products/facets', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns the three facet arrays with capped in meta', async () => {
    routeMocks.facets = (async () => ({
      categories: ['Laptops', 'Phones'],
      brands: ['Acme'],
      names: ['Alpha Phone'],
      capped: false,
    })) as never;
    const res = await GET(facetsRequest());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toEqual({
      categories: ['Laptops', 'Phones'],
      brands: ['Acme'],
      names: ['Alpha Phone'],
    });
    expect(json.meta.capped).toBe(false);
  });

  it('returns 500 when the service throws (never an empty facet set)', async () => {
    routeMocks.facets = (async () => {
      throw new Error('boom');
    }) as never;
    const res = await GET(facetsRequest());
    expect(res.status).toBe(500);
  });
});
