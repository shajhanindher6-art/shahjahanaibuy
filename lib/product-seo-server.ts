/**
 * Server-only fetch for product SEO facts (P0 fix, 2026-11-09 audit).
 *
 * Kept separate from lib/product-seo.ts on purpose: this file imports
 * the Supabase server client (next/headers), which cannot run in the
 * plain-Node vitest environment — the pure builders stay testable.
 *
 * No React cache() here: this repo runs React 18.2 (Next 13.5),
 * where `cache` from 'react' does not exist yet. generateMetadata
 * and the page each call getProductSeo once per request; the product
 * row itself is deduped by the service's own SWR cache
 * (getCachedProductBySlug, 60s fresh / 5min stale), and — since
 * Section 18, item 26 — so are the merchant listings
 * (getCachedMerchantProducts) and the review summary
 * (getCachedReviewSummary): the second call serves the first
 * call's cached results instead of re-querying.
 */

import { createSupabaseServerClient } from '@/lib/supabase/server';
import { getCachedProductBySlug, getLowestMerchantPrices } from '@/services/products';
import { getProductImagesWithVerification } from '@/services/product-images';
import { getCachedMerchantProducts } from '@/services/commerce';
import { getCachedReviewSummary } from '@/services/reviews';
import { deriveOfferPriceValidUntil } from '@/lib/product-seo';
import type { ProductSeoData } from '@/lib/product-seo';

/**
 * Server-side SEO facts for one product slug.
 * Returns null for an unknown slug (the page then 404s) or on error.
 */
export async function getProductSeo(
  slug: string
): Promise<ProductSeoData | null> {
  try {
    const supabase = await createSupabaseServerClient();
    const product = await getCachedProductBySlug(supabase, slug);
    if (!product) return null;

    // Phase 4 (perf): the three reads below are independent once
    // product.id is known — one Promise.all instead of three
    // sequential round-trips on every first product-page render.
    // The gallery call keeps its own catch: a gallery failure
    // still yields a null verification status, never a null page.
    const [listings, summary, gallery, lowestMap] = await Promise.all([
      getCachedMerchantProducts(supabase, product.id),
      getCachedReviewSummary(supabase, product.id),
      getProductImagesWithVerification(supabase, product.id).catch(
        () => null
      ),
      getLowestMerchantPrices(supabase, [product.id]).catch(
        () => new Map()
      ),
    ]);
    // Cheapest first (the service orders by price ascending).
    // Cached (Section 18, item 26): generateMetadata and the page
    // body each call getProductSeo per request — the second call
    // hits these SWR caches instead of re-querying.
    const cheapest = listings[0] ?? null;
    // H-06 Task 2 — the SEO price is the single per-currency
    // entry, and ONLY when its currency is recorded (not assumed
    // and not an unresolvable id). Mixed currencies (several
    // entries) or an assumed/unknown currency mean there is NO
    // single honest offer price: lowestPrice + priceCurrency read
    // as null and buildProductJsonLd suppresses the Offer entirely
    // (no 'USD' fallback, no guessed currency). The product page
    // itself still renders the real per-currency prices.
    const entries = lowestMap.get(product.id)?.cheapestByCurrency ?? [];
    const singleRecordedEntry =
      entries.length === 1 &&
      !entries[0].currencyAssumed &&
      !entries[0].unknownCurrencyId
        ? entries[0]
        : null;

    // FINAL 100%, F-P2-33 — the primary gallery image's
    // verification verdict (migration 069; null when unknown or
    // when there are no gallery rows). A known-broken image must
    // never become the og:image; an unchecked hotlink keeps the
    // previous behaviour.
    const primary =
      gallery?.images.find((img) => img.isPrimary) ?? gallery?.images[0];
    const imageVerificationStatus: ProductSeoData['imageVerificationStatus'] =
      primary?.verificationStatus ?? null;

    return {
      id: product.id,
      name: product.name,
      slug: product.slug,
      description: product.description,
      brand: product.brand,
      category: product.category,
      imageUrl: product.imageUrl,
      imageVerificationStatus,
      gtin: product.gtin,
      confidenceScore: product.confidenceScore,
      lowestPrice: singleRecordedEntry ? singleRecordedEntry.price : null,
      priceCurrency: singleRecordedEntry ? singleRecordedEntry.currencyCode : null,
      priceCurrencyAssumed:
        entries.length === 1 ? entries[0].currencyAssumed : entries.length > 1,
      // SEO Batch 2 (M-01): distinct merchants with a recorded
      // listing — the meta description quotes this count. A
      // merchant with two listings still counts once.
      retailerCount: new Set(
        listings
          .map((l) => l.merchantId)
          .filter((id) => typeof id === 'string' && id.length > 0)
      ).size,
      // Section 17, Stage C item 14: verification of the shown
      // lowest price — the cheapest listing's own status when a
      // listing exists (it is the price the page shows), else the
      // product-level rollup. Pre-migration both read 'unverified'.
      priceVerificationStatus:
        singleRecordedEntry?.priceVerificationStatus ??
        cheapest?.priceVerificationStatus ??
        product.priceVerificationStatus ??
        'unverified',
      priceVerifiedAt:
        singleRecordedEntry?.priceVerifiedAt ??
        cheapest?.priceVerifiedAt ??
        product.priceVerifiedAt ??
        null,
      // Section 15 P1-11: the recorded freshness timestamp travels
      // with the SEO facts so the page can render "Prices last
      // checked" server-side — no extra query, no client fetch.
      dataFreshness: product.dataFreshness ?? null,
      // Section 16, item 12: validity derived from the recorded
      // freshness + the 7-day stale threshold (null when the price
      // is already stale or no freshness is recorded — the offers
      // block is then suppressed or dateless, never backdated).
      priceValidUntil: deriveOfferPriceValidUntil(product.dataFreshness ?? null),
      inStock:
        listings.length === 0
          ? null
          : listings.some(
              (l) => l.inStock || l.availability === 'in_stock'
            ),
      averageRating: summary.averageRating,
      reviewCount: summary.totalReviews,
    };
  } catch {
    return null;
  }
}
