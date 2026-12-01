/**
 * Phase 4 (Audit 4, P5) — product facets endpoint backing.
 *
 * The search page used to fetch `/api/v1/products?pageSize=100`
 * and build distinct categories / brands / names client-side from
 * 100 FULL product rows — prices, images, specs, everything —
 * just for three dropdown lists. That caps facets at 100 products
 * (silently incomplete past 100) and ships kilobytes of unused
 * fields on every search-page load.
 *
 * This service reads only the three narrow columns
 * (`category`, `brand`, `name`) and dedupes + sorts server-side,
 * so the response is three string arrays and nothing else. Same
 * visibility rules as the public list (`services/products.ts`
 * getProducts): published only, non-deleted, health-check row
 * excluded — with the same 42703 retry (migration 045 unapplied)
 * that drops the status filter instead of failing the request.
 * PostgREST has no DISTINCT, so the read caps at 1000 rows and
 * reports `capped: true` when it hits the cap; the catalog is 10
 * products today, so this is headroom, not a live limit.
 */
import type { AnySupabaseClient } from '@/lib/supabase/types';

/** PostgREST/Postgres code for "column does not exist" (same helper as services/products.ts). */
function isUndefinedColumnError(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '42703';
}

export interface ProductFacets {
  categories: string[];
  brands: string[];
  names: string[];
  /** True when the read hit the 1000-row cap (facets may be incomplete). */
  capped: boolean;
}

export const PRODUCT_FACETS_LIMIT = 1000;

/** The database health-check row, excluded exactly like getProducts. */
const EXCLUDED_SLUG = 'sample-laptop';

function collect(values: Array<string | null | undefined>): string[] {
  const set = new Set<string>();
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) set.add(value.trim());
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

export async function getProductFacets(supabase: AnySupabaseClient): Promise<ProductFacets> {
  const runQuery = async (withStatus: boolean) => {
    let query = supabase
      .from('products')
      .select('category,brand,name')
      .is('deleted_at', null)
      .neq('slug', EXCLUDED_SLUG)
      .order('name', { ascending: true })
      .limit(PRODUCT_FACETS_LIMIT);
    if (withStatus) query = query.eq('status', 'published');
    return query;
  };

  let { data, error } = await runQuery(true);
  if (error && isUndefinedColumnError(error)) {
    // 42703 (migration 045 unapplied): retry without the status
    // filter — pre-migration rows were already public.
    ({ data, error } = await runQuery(false));
  }
  if (error) {
    // Any other error is rethrown: a facets failure must surface,
    // never render as an empty dropdown set.
    throw error;
  }
  const rows = (data ?? []) as Array<{ category?: string | null; brand?: string | null; name?: string | null }>;

  return {
    categories: collect(rows.map((r) => r.category)),
    brands: collect(rows.map((r) => r.brand)),
    names: collect(rows.map((r) => r.name)),
    capped: rows.length >= PRODUCT_FACETS_LIMIT,
  };
}
