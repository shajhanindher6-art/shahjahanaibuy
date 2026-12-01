/**
 * API v1 product facets endpoint.
 * GET /api/v1/products/facets — distinct categories, brands and
 * product names for the search-page dropdowns + did-you-mean
 * token set.
 *
 * Phase 4 (Audit 4, P5): the search page used to fetch
 * `/api/v1/products?pageSize=100` and build these lists
 * client-side from 100 FULL product rows. This endpoint returns
 * three sorted string arrays and nothing else (narrow columns,
 * server-side dedupe), so the payload is a fraction of the old
 * one and facets stop silently capping at 100 products.
 *
 * Response: apiSuccess({ categories, brands, names }, 200,
 * { capped }) — `capped: true` when the read hit the 1000-row
 * cap (see services/product-facets.ts).
 */
import type { NextRequest } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { apiSuccess, internalError } from '@/lib/api/responses';
import { logApiRequest, rateLimitResponse, getClientIp } from '@/lib/api/middleware';
import { getProductFacets } from '@/services/product-facets';
import { logApiError } from '@/lib/api/error-logging';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  logApiRequest(request, { endpoint: 'products/facets' });
  // Rate limit: 120 requests/min per IP (same as the products list).
  const limited = await rateLimitResponse(`products-facets:${getClientIp(request)}`, 120);
  if (limited) return limited;

  try {
    const supabase = await createSupabaseServerClient();
    const facets = await getProductFacets(supabase);
    return apiSuccess(
      { categories: facets.categories, brands: facets.brands, names: facets.names },
      200,
      { capped: facets.capped }
    );
  } catch (err) {
    logApiError(err, { request, route: 'products/facets', status: 500 });
    return internalError('Failed to fetch product facets');
  }
}
