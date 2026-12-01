/**
 * Bounded slug lists for generateStaticParams (SEO Batch 2, M-10).
 *
 * /products/[slug], /categories/[slug] and /brands/[slug] had no
 * generateStaticParams at all, while blog/events/stores/find all
 * enumerate theirs. The pages are force-dynamic (live catalog data
 * at request time — same reason as /stores/[country]/[slug], whose
 * header documents the pattern), so these params are NOT
 * prerendered; they enumerate the routes for the crawler-facing
 * static-params contract, and `dynamicParams = true` on the pages
 * means any slug outside the bounded list still renders on demand.
 *
 * FAIL-OPEN BY DESIGN: any error — placeholder env at build time,
 * an unreachable database, a timeout — returns [] instead of
 * throwing, so a sitemap-style DB outage can never fail the build.
 * The queries mirror app/sitemap.ts: the anon client (no
 * next/headers — generateStaticParams runs at build time, where
 * cookies()/headers() are unavailable), the sample-laptop
 * exclusion, newest-first order, a 500-row bound, and the same 10s
 * abort guard.
 */

import { createClient } from '@supabase/supabase-js';
import { env } from '@/lib/config/env';
import {
  deriveTaxonomySlugs,
  type TaxonomyKind,
} from '@/lib/brand-category-seo';
import { EXCLUDED_SLUGS } from '@/lib/public-products';

const STATIC_PARAMS_TIMEOUT_MS = 10_000;
const STATIC_PARAMS_LIMIT = 500;

function anonClient() {
  return createClient(env.supabaseUrl, env.supabaseAnonKey, {
    auth: { persistSession: false },
  });
}

/** Top 500 product slugs by updated_at (newest first). */
export async function getProductSlugsForStaticParams(): Promise<
  Array<{ slug: string }>
> {
  try {
    const supabase = anonClient();
    const { data } = await supabase
      .from('products')
      .select('slug')
      .is('deleted_at', null)
      .neq('slug', EXCLUDED_SLUGS[0])
      .order('updated_at', { ascending: false })
      .limit(STATIC_PARAMS_LIMIT)
      .abortSignal(AbortSignal.timeout(STATIC_PARAMS_TIMEOUT_MS));
    if (!data) return [];
    return (data as Array<{ slug: string | null }>)
      .map((row) => row.slug)
      .filter(
        (slug): slug is string =>
          typeof slug === 'string' && slug.length > 0
      )
      .map((slug) => ({ slug }));
  } catch {
    return [];
  }
}

/** Brand or category slugs derived from the products table only. */
export async function getTaxonomySlugsForStaticParams(
  kind: TaxonomyKind
): Promise<Array<{ slug: string }>> {
  try {
    const supabase = anonClient();
    const { data } = await supabase
      .from('products')
      .select('brand, category')
      .is('deleted_at', null)
      .neq('slug', EXCLUDED_SLUGS[0])
      .order('updated_at', { ascending: false })
      .limit(STATIC_PARAMS_LIMIT)
      .abortSignal(AbortSignal.timeout(STATIC_PARAMS_TIMEOUT_MS));
    if (!data) return [];
    const values = (
      data as Array<{ brand: string | null; category: string | null }>
    ).map((row) => (kind === 'brand' ? row.brand : row.category));
    return deriveTaxonomySlugs(values).map(({ slug }) => ({ slug }));
  } catch {
    return [];
  }
}
