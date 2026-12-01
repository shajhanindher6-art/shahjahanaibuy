/**
 * Server-side product data for SEO (P0 fix, 2026-11-09 audit).
 *
 * Product pages were 100% client-rendered: every product shared one
 * generic <title>, and the h1, description and JSON-LD only existed
 * after JavaScript ran and the API answered — a no-JS view of the
 * MacBook page showed nothing but the generic title, so Google saw
 * no product at all. The pure builders in this module turn the small
 * set of facts the server page needs (product row, cheapest recorded
 * merchant price, review aggregate — fetched by
 * lib/product-seo-server.ts) into metadata + JSON-LD before any
 * client JavaScript runs.
 *
 * Only RECORDED data is used here, with the same honesty rules as
 * the client page: no offers block when there is no priced listing,
 * no availability claim when listings are unknown, and no aggregate
 * rating when there are zero real reviews.
 */

import type { Metadata } from 'next';
import {
  deriveOfferPriceValidUntil,
  getFreshnessStatus,
  STALE_PRICE_DAYS,
} from '@/lib/price-freshness';
import { isRenderableImageUrl } from '@/lib/image-allowlist';
import {
  buildBreadcrumbJsonLd,
  toJsonLdGraph,
} from '@/lib/json-ld';

export interface ProductSeoData {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  imageUrl: string | null;
  gtin: string | null;
  /**
   * FINAL 100%, F-P2-33 — per-image verification verdict for the
   * primary gallery image (migration 069; null when unknown or
   * when the product has no gallery rows). buildProductMetadata
   * emits og:image / twitter:image only when the image is not
   * KNOWN broken: 'unreachable' / 'invalid' suppress the tags,
   * 'verified' / 'unchecked' / null keep the previous behaviour
   * (the products.image_url hotlink). Honest-empty when no image
   * URL exists at all.
   */
  imageVerificationStatus?: import('@/services/pipeline/image-processing').ImageVerificationStatus | null;
  /**
   * Final 100% — F-P2-03 (legacy, optional): the pipeline's
   * field-presence count. Never rendered, never a completion
   * score; kept optional so older literals keep compiling.
   */
  confidenceScore?: number;
  /**
   * H-06 Task 2 — cheapest recorded merchant price, or null when
   * no priced listing exists. Now SINGLE-CURRENCY ONLY: the price
   * of the product's one per-currency entry, and ONLY when that
   * entry's currency is recorded (not assumed) — see
   * lib/product-seo-server.ts. A product priced in several
   * currencies, or only in an unrecorded currency, has
   * lowestPrice null HERE (its real prices still render on the
   * product page itself); the meta description and the JSON-LD
   * Offer then omit the price instead of quoting a guessed one.
   */
  lowestPrice: number | null;
  /**
   * H-06 Task 2 — the recorded currency of `lowestPrice` (3-letter
   * code), or null when there is no single recorded-currency price
   * (mixed currencies, assumed currency, or no price). The JSON-LD
   * Offer's `priceCurrency` is exactly this — never a hardcoded
   * 'USD' fallback.
   */
  priceCurrency?: string | null;
  /** True when the product's (single) price currency was assumed, not recorded. */
  priceCurrencyAssumed?: boolean;
  /**
   * Recorded `products.data_freshness` — when this product's prices
   * were last checked (Section 15 P1-11: the product page renders
   * "Prices last checked" server-side from this value). Null when
   * the row carries no freshness timestamp; the page then renders
   * no label rather than an invented date.
   */
  dataFreshness: string | null;
  /**
   * ISO date until which the recorded price is valid, or null.
   *
   * POLICY (Section 16, item 12): crawlers used to read the
   * 10-day-stale recorded price as a current offer with no validity
   * date at all. Merchant data carries no validity window, so the
   * date is DERIVED, never invented: data_freshness + the 7-day
   * stale threshold (STALE_PRICE_DAYS, same threshold as the stale
   * badge on the product page) — the price is treated as valid
   * until the day it would be called stale. And once the recorded
   * price IS stale (older than 7 days), buildProductJsonLd drops
   * the offers block entirely (see below), so no crawler ever reads
   * a stale price as a current offer. A null here means "no
   * validity date": either no freshness is recorded, or the price
   * is already stale. lib/product-seo-server.ts computes this from
   * the row's data_freshness at request time.
   */
  priceValidUntil: string | null;
  /** True when any listing is in stock; null when no listings exist. */
  inStock: boolean | null;
  /**
   * SEO Batch 2 (M-01): distinct merchants with a recorded listing
   * for this product (0 when there are no listings). Optional so
   * older ProductSeoData literals keep compiling; populated by
   * getProductSeo from the merchant listings it already fetches.
   * The meta description quotes this count — never a guessed
   * retailer number — and omits the clause entirely when 0.
   */
  retailerCount?: number;
  averageRating: number;
  reviewCount: number;
  /**
   * Section 17, Stage C item 14 (migration 045, unapplied):
   * verification of the shown lowest price. Optional so older
   * ProductSeoData literals (tests) keep compiling — the page
   * treats a missing value as 'unverified'. Sourced from the
   * cheapest listing when one exists, else the product rollup.
   */
  priceVerificationStatus?: import('@/services/price-verification').PriceVerificationStatus;
  priceVerifiedAt?: string | null;
}

/** The product fields the client component accepts as its initial (SSR) data. */
export interface ProductInitialData {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  imageUrl: string | null;
  gtin: string | null;
  /** Final 100% — F-P2-03: legacy field-presence count, optional, never rendered. */
  confidenceScore?: number;
}

export function toInitialProduct(seo: ProductSeoData): ProductInitialData {
  return {
    id: seo.id,
    name: seo.name,
    slug: seo.slug,
    description: seo.description,
    brand: seo.brand,
    category: seo.category,
    imageUrl: seo.imageUrl,
    gtin: seo.gtin,
    confidenceScore: seo.confidenceScore,
  };
}

/**
 * SEO Batch 2 (M-01) — meta descriptions are built from recorded
 * facts only, never invented copy. The recorded product description
 * is the base (or a generic fallback when none is recorded); extra
 * sentences are appended only when the fact behind them is known:
 * - a lowest price is quoted ONLY when priceValidUntil is set.
 *   getProductSeo derives that date from the recorded freshness at
 *   request time and leaves it null when the price is stale or its
 *   age is unknown — the same gate as the JSON-LD offers block —
 *   so a stale price can never be quoted here as current;
 * - the retailer count comes from retailerCount (distinct merchants
 *   with a recorded listing), never a guessed number;
 * - a rating is quoted only with ≥1 real review.
 * An extra sentence is kept only while the whole description still
 * fits the ~160-character display budget; a long recorded
 * description is returned as-is rather than truncated mid-word.
 * With no known facts the thin recorded description is returned
 * unchanged — honest, not padded with invented differentiators.
 */
const META_DESCRIPTION_MAX_LENGTH = 160;

/**
 * H-06 Task 2 — format a price in its ACTUAL recorded currency
 * (never USD unconditionally). Callers must only pass a currency
 * that was recorded, not assumed; an invalid code falls back to
 * "<CODE> <amount>" rather than guessing USD.
 */
function formatPriceInCurrency(price: number, currencyCode: string): string {
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currencyCode,
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    }).format(price);
  } catch {
    return `${currencyCode} ${price.toFixed(2)}`;
  }
}

export function buildProductDescription(seo: ProductSeoData): string {
  const hasRecordedDescription = Boolean(seo.description?.trim());
  const retailerPhrase =
    typeof seo.retailerCount === 'number' && seo.retailerCount > 0
      ? `${seo.retailerCount} ${seo.retailerCount === 1 ? 'retailer' : 'retailers'}`
      : null;
  const base = hasRecordedDescription
    ? seo.description!.trim()
    : `${seo.name}${seo.brand ? ` by ${seo.brand}` : ''} — compare prices across ${
        retailerPhrase ?? 'retailers'
      }, track price history and check the deal score on SmartBuy AI.`;
  const extras: string[] = [];
  // Fresh price only (see the gate note above), and only when
  // the price's currency is actually recorded — a price in an
  // assumed or mixed currency is never quoted as "From $…".
  if (
    seo.lowestPrice !== null &&
    seo.priceValidUntil !== null &&
    seo.priceCurrency &&
    !seo.priceCurrencyAssumed
  ) {
    extras.push(`From ${formatPriceInCurrency(seo.lowestPrice, seo.priceCurrency)}.`);
  }
  // Retailer count — only when the description is recorded (the
  // fallback already carries the count, baked in above).
  if (hasRecordedDescription && retailerPhrase) {
    extras.push(`Compare prices across ${retailerPhrase}.`);
  }
  if (seo.reviewCount > 0) {
    extras.push(
      `Rated ${seo.averageRating} out of 5 from ${seo.reviewCount} ${
        seo.reviewCount === 1 ? 'review' : 'reviews'
      }.`
    );
  }
  let description = base;
  for (const extra of extras) {
    const candidate = `${description} ${extra}`;
    if (candidate.length <= META_DESCRIPTION_MAX_LENGTH) {
      description = candidate;
    }
  }
  return description;
}

/**
 * Per-product metadata. Title is the bare product name on purpose:
 * the root layout's title template appends " | SmartBuy AI".
 */
export function buildProductMetadata(
  seo: ProductSeoData,
  siteUrl: string
): Metadata {
  const description = buildProductDescription(seo);
  const url = `${siteUrl}/products/${seo.slug}`;
  const ogTitle = `${seo.name} — SmartBuy AI`;
  // FINAL 100%, F-P2-33 — social image only when a (verified or
  // unchecked) image exists; a KNOWN-broken image is never
  // advertised to crawlers, and no image means no og:image /
  // twitter:image tags at all (honest-empty).
  // Phase 4 (Audit 3): the 'unchecked' case used to pass with NO
  // URL validation at all — an http:/IP-literal stored URL was
  // advertised to crawlers. The render gate now applies here too.
  const socialImageUrl =
    seo.imageUrl &&
    seo.imageVerificationStatus !== 'unreachable' &&
    seo.imageVerificationStatus !== 'invalid' &&
    isRenderableImageUrl(seo.imageUrl)
      ? seo.imageUrl
      : null;
  return {
    title: seo.name,
    description,
    alternates: { canonical: url },
    openGraph: {
      title: ogTitle,
      description,
      url,
      // SEO Batch 2 (L-10, NO-CHANGE): 'product' would be the
      // correct Open Graph type here, but Next 13.5.9's Metadata
      // type rejects it — its openGraph.type union has no 'product'
      // member (tsc TS2322, proven by attempting the change), so
      // emitting it needs a type-unsafe cast. 'website' stays until
      // a Next.js upgrade widens the union; revisit then.
      type: 'website',
      locale: 'en_US',
      images: socialImageUrl
        ? [{ url: socialImageUrl, alt: seo.name }]
        : undefined,
    },
    twitter: {
      card: 'summary_large_image',
      title: ogTitle,
      description,
      images: socialImageUrl ? [socialImageUrl] : undefined,
      // NOTE: no `site` / `creator` here — those need a real @handle
      // and SmartBuy AI has no verified X/Twitter handle on record.
      // Inventing one would put a false handle in every product
      // page's metadata. Owner step: add the real handle here (and
      // in the root layout) once the account exists — see docs/seo.md.
    },
  };
}

/**
 * Derive the offer validity date from the recorded freshness
 * (Section 16, item 12 policy — see ProductSeoData.priceValidUntil).
 *
 * S2-6: the implementation lives in lib/price-freshness.ts
 * (deriveOfferPriceValidUntil) — this is a delegating re-export so
 * existing importers (lib/product-seo-server.ts, tests) keep
 * working unchanged. Do not re-implement the arithmetic here.
 */
export { deriveOfferPriceValidUntil } from '@/lib/price-freshness';

/**
 * Server-rendered Product JSON-LD, plus a BreadcrumbList, in one
 * `@graph` document. Same honesty rules as the client page used to
 * apply: offers only with a recorded price, availability only when
 * listings are known, aggregateRating only with ≥1 review.
 * The /products index page exists (Section 14); this breadcrumb
 * still lists Home → this product only, matching the page's own
 * breadcrumb trail — the index is not a step on the product trail.
 *
 * Section 16, item 12: the offers block is SUPPRESSED when the
 * recorded price is stale (older than STALE_PRICE_DAYS) — crawlers
 * must never read a stale price as a current offer. Final 100%
 * (F-P2-16): an UNKNOWN age suppresses the offer too — a missing
 * check date is not "not stale", so no offer renders without a
 * known-fresh price. While fresh, the offer carries
 * priceValidUntil (recorded when present, otherwise derived from
 * data_freshness by deriveOfferPriceValidUntil). `now` is
 * injectable for tests; it defaults to the request time.
 */
export function buildProductJsonLd(
  seo: ProductSeoData,
  siteUrl: string,
  now: Date = new Date()
): string {
  const url = `${siteUrl}/products/${seo.slug}`;
  // Stale recorded price → no offer at all (see the policy above).
  // Final 100% — F-P2-16: an UNKNOWN age is treated the same way.
  // isPriceStale returns false when no check date is recorded, and
  // that false used to read as "not stale" — i.e. implicitly fresh
  // — so an offer with no recorded freshness still rendered. An
  // offer is only shown when the price is KNOWN fresh; unknown age
  // suppresses the offer exactly like stale age does.
  const freshness = getFreshnessStatus(seo.dataFreshness, now);
  const offerStale = freshness.status !== 'fresh';
  // H-06 Task 2 — the Offer is emitted ONLY when the product has
  // exactly one currency entry AND its currency is recorded (not
  // assumed). lib/product-seo-server.ts already folds that rule
  // into `lowestPrice`/`priceCurrency` (null unless single +
  // recorded), and the guard below re-checks it so a hand-built
  // ProductSeoData can never smuggle a guessed currency in:
  // unknown currency (assumed) or mixed currencies SUPPRESS the
  // Offer entirely — no `priceCurrency: 'USD'` fallback, no
  // guessed currency. The freshness gate is otherwise unchanged
  // (stale → no offer, as before).
  const hasSingleRecordedCurrency =
    seo.lowestPrice !== null && !!seo.priceCurrency && !seo.priceCurrencyAssumed;
  const showOffer = hasSingleRecordedCurrency && !offerStale;
  const priceValidUntil =
    seo.priceValidUntil ?? deriveOfferPriceValidUntil(seo.dataFreshness, now);
  const product: Record<string, unknown> = {
    '@type': 'Product',
    name: seo.name,
    description: seo.description ?? undefined,
    brand: seo.brand ? { '@type': 'Brand', name: seo.brand } : undefined,
    category: seo.category ?? undefined,
    // Phase 4 (Audit 3): JSON-LD used to carry seo.imageUrl with
    // NO gate at all. Same render gate as og:image above.
    image: seo.imageUrl && isRenderableImageUrl(seo.imageUrl) ? seo.imageUrl : undefined,
    gtin: seo.gtin ?? undefined,
    url,
    offers:
      showOffer
        ? {
            '@type': 'Offer',
            price: seo.lowestPrice,
            priceCurrency: seo.priceCurrency,
            url,
            ...(priceValidUntil ? { priceValidUntil } : {}),
            availability:
              seo.inStock === null
                ? undefined
                : seo.inStock
                  ? 'https://schema.org/InStock'
                  : 'https://schema.org/OutOfStock',
          }
        : undefined,
    aggregateRating:
      seo.reviewCount > 0
        ? {
            '@type': 'AggregateRating',
            ratingValue: seo.averageRating,
            reviewCount: seo.reviewCount,
          }
        : undefined,
  };
  const breadcrumb = buildBreadcrumbJsonLd(siteUrl, [
    { name: 'Home', path: '/' },
    { name: seo.name },
  ]);
  return toJsonLdGraph(product, breadcrumb);
}
