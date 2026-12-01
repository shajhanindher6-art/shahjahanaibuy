/**
 * API v1 product merchant listings endpoint.
 * GET /api/v1/products/[slug]/merchants — merchant listings for a product.
 */

import type { NextRequest } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { apiSuccess, notFound, internalError } from '@/lib/api/responses';
import { logApiRequest, rateLimitResponse, getClientIp } from '@/lib/api/middleware';
import { getCachedProductBySlug } from '@/services/products';
import { getMerchantProducts, getMerchants } from '@/services/commerce';
import { expireBestBuyLinks } from '@/lib/bestbuy-terms';
import {
  buildGeoAffiliateUrl,
  isGeoAffiliateEnabled,
  resolveGeoCountry,
} from '@/services/affiliate-geo';

import { logApiError } from '@/lib/api/error-logging';
// Section 14, Chunk 1 — live per-request data: never statically prerendered.
export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  { params }: { params: { slug: string } }
) {
  logApiRequest(request, { endpoint: 'products.merchants', slug: params.slug });
  // Rate limit: 120 requests/min per IP (see docs/rate-limits.md).
  const limited = await rateLimitResponse(`products.slug.merchants:${getClientIp(request)}`, 120);
  if (limited) return limited;

  try {
    const supabase = await createSupabaseServerClient();
    const product = await getCachedProductBySlug(supabase, params.slug);

    if (!product) {
      return notFound('Product not found');
    }

    // Phase 4 (perf): listings and merchants are independent once
    // product.id is known — one Promise.all instead of two
    // sequential round-trips.
    const [listings, merchants] = await Promise.all([
      getMerchantProducts(supabase, product.id),
      getMerchants(supabase),
    ]);

    // Listings carry only a merchantId; a UUID is useless to a
    // shopper, so attach the merchant name here (no existing
    // consumer of this endpoint relied on the bare shape).
    const nameById = new Map(merchants.map((m) => [m.id, m.name]));
    const slugById = new Map(merchants.map((m) => [m.id, m.slug]));

    // Phase 3 (Best Buy terms): a Best Buy response link is
    // usable for 7 days from the fetch that issued it. Expired
    // links are nulled here, server-side — the listing row stays
    // with its price and "Last checked" date, but no dead link is
    // shown. Other merchants are unaffected.
    const withFreshLinks = expireBestBuyLinks(listings, slugById);

    // Phase 3 Prep: geo-targeted affiliate transform, server-side.
    // Country precedence: Vercel geo header, then the visitor's saved
    // region cookie, then the US fallback. ENV-GATED: with no tag /
    // publisher id configured, buildGeoAffiliateUrl returns every URL
    // unchanged, so today's plain search links are untouched.
    const country = resolveGeoCountry(
      request.headers.get('x-vercel-ip-country'),
      request.cookies.get('sb-country')?.value ?? null
    );
    const withNames = withFreshLinks.map((listing) => ({
      ...listing,
      merchantName: nameById.get(listing.merchantId) ?? null,
      url: buildGeoAffiliateUrl(listing.url, country),
    }));

    // affiliateEnabled drives the on-page disclosure note only; tag
    // values themselves are never exposed through this endpoint.
    return apiSuccess(withNames, 200, {
      affiliateEnabled: isGeoAffiliateEnabled(),
    });
  } catch (err) {
    logApiError(err, { request, route: 'products.merchants', status: 500 });
    return internalError('Failed to fetch merchant listings');
  }
}
