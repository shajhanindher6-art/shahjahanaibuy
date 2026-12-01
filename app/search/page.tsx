/**
 * Search page — server shell (Cycle 5, M-16/M-47).
 *
 * The interactive page lives in
 * components/search/search-page-client.tsx. This shell runs the
 * same ai-search query server-side for `?q=` (the same
 * getCachedAISearch the /api/v1/ai-search route serves, so the SSR
 * rows and the API rows are the same data) and passes the first
 * page as `initialSearch`, so crawlers and no-JS visitors see the
 * query echo, real result cards — or the honest "no results" empty
 * state the client renders from a seeded empty search — in the
 * HTML instead of an empty shell. Filters, sort and page come
 * from the URL, exactly as the client sends them, so the SSR rows
 * are the rows the client would have fetched.
 *
 * Seeding rule: only a NON-EMPTY result is seeded. A zero-result
 * search is left unseeded on purpose — the web-fallback leg (which
 * only runs when the catalog returns nothing) lives in the API
 * route, and the client fetch runs it; seeding an empty result
 * would suppress that fetch and hide web results. The client
 * re-fetches whenever the query, filters, sort or page change, and
 * the live-web toggle still triggers a client search.
 *
 * force-dynamic: the list is read at request time. A static
 * prerender at build time would run against placeholder env and
 * bake in an empty list.
 */

import type { Metadata } from 'next';
import { appConfig } from '@/lib/config/app';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import {
  AI_SEARCH_SORT_KEYS,
  getCachedAISearch,
  type AISearchSortKey,
} from '@/services/ai-search';
import type { SearchFilters } from '@/types/ai';
import SearchPageClient, {
  type InitialSearchData,
} from '@/components/search/search-page-client';

export const dynamic = 'force-dynamic';

const SEARCH_PAGE_SIZE = 10;

function firstParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

/**
 * SEO Batch 2 (M-04): a search-results URL (`/search?q=…`) is a
 * query variant, not a page — it is noindexed (follow stays on,
 * so the result links are still crawled). The bare /search landing
 * page keeps the layout's indexable metadata. This lives here, not
 * in the layout, because layout metadata is static: only the page
 * receives searchParams. Query variants already canonicalise to
 * bare /search (layout); the noindex makes the signal explicit.
 * The bare page's sitemap priority was lowered alongside (0.9/daily
 * → 0.5/weekly in app/sitemap.ts).
 */
export async function generateMetadata({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>;
}): Promise<Metadata> {
  const canonical = `${appConfig.url}/search`;
  if (!firstParam(searchParams.q).trim()) {
    return { alternates: { canonical } };
  }
  return {
    alternates: { canonical },
    robots: { index: false, follow: true },
  };
}

export default async function SearchPage({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>;
}) {
  const q = firstParam(searchParams.q).trim();

  let initialSearch: InitialSearchData | undefined;
  if (q) {
    try {
      const sortParam = firstParam(searchParams.sort);
      const sort: AISearchSortKey = (
        AI_SEARCH_SORT_KEYS as string[]
      ).includes(sortParam)
        ? (sortParam as AISearchSortKey)
        : 'relevance';
      const page = Math.max(1, Number(firstParam(searchParams.page)) || 1);
      const band = firstParam(searchParams.band);
      const filters: SearchFilters = {};
      const category = firstParam(searchParams.category);
      if (category) filters.category = category;
      const brand = firstParam(searchParams.brand);
      if (brand) filters.brand = brand;
      const max = Number(firstParam(searchParams.max));
      if (Number.isFinite(max) && max > 0) filters.budgetMax = max;
      const minRating = Number(firstParam(searchParams.minRating));
      if (Number.isFinite(minRating) && minRating > 0) filters.minRating = minRating;
      const store = firstParam(searchParams.store);
      if (store) filters.store = store;
      if (band === 'under-100' || band === '100-500' || band === '500-plus') {
        filters.priceBand = band;
      }

      const supabase = await createSupabaseServerClient();
      const result = await getCachedAISearch(supabase, {
        query: q,
        page,
        pageSize: SEARCH_PAGE_SIZE,
        sort,
        filters,
      });
      // Seed only a non-empty result (see the header note: an
      // empty result must still run the client's web-fallback leg).
      if (result.results.length > 0) {
        initialSearch = {
          query: q,
          // Same payload shape the client already consumes from
          // /api/v1/ai-search (the route returns these results
          // unchanged), so the cast re-types an identical wire
          // shape, not a new mapping.
          results: result.results as unknown as InitialSearchData['results'],
          total: result.total,
          page: result.page,
          parsedIntent: result.parsedIntent as unknown as InitialSearchData['parsedIntent'],
          compareProducts: result.compareProducts ?? [],
          didYouMean: result.didYouMean ?? null,
        };
      }
    } catch {
      // Server search failed — the client component fetches as before.
      initialSearch = undefined;
    }
  }

  return <SearchPageClient initialSearch={initialSearch} />;
}
