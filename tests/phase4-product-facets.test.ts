/**
 * Phase 4 (Audit 4, P5) — product facets endpoint.
 *
 * The search page used to fetch `/api/v1/products?pageSize=100`
 * and build distinct categories / brands / names client-side from
 * 100 FULL product rows. `getProductFacets` reads only the three
 * narrow columns and dedupes + sorts server-side; the route
 * returns three string arrays (+ `capped`).
 *
 * Service tests use a fake client (no DB). Route tests live in
 * tests/phase4-product-facets-route.test.ts (module-boundary mocks
 * would hijack this file's service import if kept together).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  getProductFacets,
  PRODUCT_FACETS_LIMIT,
  type ProductFacets,
} from '@/services/product-facets';

type Row = Record<string, unknown>;

/** Minimal thenable fake: chain methods record calls; awaiting resolves the canned result. */
function fakeFacetsClient(opts: {
  rows: Row[];
  failOnStatus?: boolean;
  failWith?: { code?: string; message: string } | null;
}) {
  const calls: string[] = [];
  let statusFiltered = false;
  const query = {
    calls,
    select(columns: string) {
      calls.push(`select:${columns}`);
      // A new query build starts a fresh attempt: the previous
      // attempt's status filter must not leak into the retry.
      statusFiltered = false;
      return this;
    },
    is() {
      calls.push('is:deleted_at:null');
      return this;
    },
    neq() {
      calls.push('neq:slug:sample-laptop');
      return this;
    },
    order() {
      calls.push('order:name');
      return this;
    },
    limit(n: number) {
      calls.push(`limit:${n}`);
      return this;
    },
    eq() {
      calls.push('eq:status:published');
      statusFiltered = true;
      return this;
    },
    then(
      resolve: (value: { data: Row[] | null; error: { code?: string; message: string } | null }) => void
    ) {
      if (opts.failWith) {
        resolve({ data: null, error: opts.failWith });
        return;
      }
      if (opts.failOnStatus && statusFiltered) {
        resolve({ data: null, error: { code: '42703', message: 'column "status" does not exist' } });
        return;
      }
      resolve({ data: opts.rows, error: null });
    },
  };
  return {
    query,
    client: { from: () => query },
  };
}

describe('getProductFacets', () => {
  it('returns deduped, sorted, trimmed categories / brands / names from narrow columns only', async () => {
    const { query, client } = fakeFacetsClient({
      rows: [
        { category: 'Laptops', brand: 'Acme', name: 'Zeta Laptop' },
        { category: 'Laptops', brand: 'Beta', name: 'Alpha Phone' },
        { category: 'Phones', brand: 'Acme', name: 'Zeta Laptop' },
        { category: '  ', brand: null, name: '' },
        { category: null, brand: 'Acme', name: '  Beta Tablet  ' },
      ],
    });
    const facets = await getProductFacets(client as never);
    expect(facets.categories).toEqual(['Laptops', 'Phones']);
    expect(facets.brands).toEqual(['Acme', 'Beta']);
    expect(facets.names).toEqual(['Alpha Phone', 'Beta Tablet', 'Zeta Laptop']);
    expect(facets.capped).toBe(false);
    // Narrow columns only — no price / image / spec column is ever selected.
    expect(query.calls).toContain('select:category,brand,name');
    expect(query.calls).toContain(`limit:${PRODUCT_FACETS_LIMIT}`);
    expect(query.calls).toContain('neq:slug:sample-laptop');
    expect(query.calls).toContain('is:deleted_at:null');
    expect(query.calls).toContain('eq:status:published');
  });

  it('retries without the status filter on 42703 (migration 045 unapplied)', async () => {
    const { query, client } = fakeFacetsClient({
      rows: [{ category: 'Laptops', brand: 'Acme', name: 'Zeta Laptop' }],
      failOnStatus: true,
    });
    const facets = await getProductFacets(client as never);
    expect(facets.categories).toEqual(['Laptops']);
    // Two attempts: with status (42703) then without.
    expect(query.calls.filter((c) => c.startsWith('select:'))).toHaveLength(2);
    expect(query.calls.filter((c) => c === 'eq:status:published')).toHaveLength(1);
  });

  it('throws a non-42703 error instead of rendering empty facets', async () => {
    const { client } = fakeFacetsClient({
      rows: [],
      failWith: { code: '42P01', message: 'relation "products" does not exist' },
    });
    await expect(getProductFacets(client as never)).rejects.toMatchObject({ code: '42P01' });
  });

  it('reports capped when the read hits the 1000-row limit', async () => {
    const rows = Array.from({ length: PRODUCT_FACETS_LIMIT }, (_, i) => ({
      category: 'Laptops',
      brand: 'Acme',
      name: `Product ${i}`,
    }));
    const { client } = fakeFacetsClient({ rows });
    const facets = await getProductFacets(client as never);
    expect(facets.capped).toBe(true);
    expect(facets.names).toHaveLength(PRODUCT_FACETS_LIMIT);
  });
});

