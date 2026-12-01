/**
 * Product detail page — server shell (P0 fix, 2026-11-09 audit).
 *
 * This page used to be a 1,600-line 'use client' component: every
 * product shared one generic <title>, and the h1, description and
 * JSON-LD only existed after JavaScript ran and ~20 API calls
 * answered — a no-JS view of the MacBook page showed nothing but the
 * generic title, so Google saw no product at all.
 *
 * Now the shell is a Server Component:
 * - generateMetadata gives every product its own title, description,
 *   canonical URL and OG/Twitter tags (lib/product-seo.ts).
 * - The Product JSON-LD is rendered here, with the request's CSP
 *   nonce, from recorded data only (lib/product-seo-server.ts).
 * - The interactive page lives in
 *   components/products/product-detail-client.tsx and receives the
 *   product row as initial data, so the hero renders on first paint
 *   instead of behind a full-page spinner.
 *
 * Unknown slugs 404 properly (app/not-found.tsx) instead of
 * rendering a client "Product not found" behind a spinner.
 */

import type { Metadata } from 'next';
import { Suspense } from 'react';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { appConfig } from '@/lib/config/app';
import {
  ProductHeroSkeleton,
  WhereToBuySkeleton,
} from '@/components/ui/skeleton';
import {
  buildProductJsonLd,
  buildProductMetadata,
  toInitialProduct,
} from '@/lib/product-seo';
import { getProductSeo } from '@/lib/product-seo-server';
import { formatLastChecked, isPriceStale } from '@/lib/price-freshness';
import { derivePriceState } from '@/lib/verification/price-state';
import {
  priceVerificationLabel,
  normalizePriceVerificationStatus,
} from '@/services/price-verification';
import ProductDetailClient from '@/components/products/product-detail-client';
import { ProductTools } from '@/components/tools/product-tools';
import { GuidedJourney } from '@/components/tools/guided-journey';
import { isGeoAffiliateEnabled } from '@/services/affiliate-geo';
import { getProductSlugsForStaticParams } from '@/lib/static-params';

// SEO Batch 2 (M-10): bounded generateStaticParams (top 500 by
// updated_at) + dynamicParams = true, following the verified
// /stores/[country]/[slug] pattern (force-dynamic, so the params
// render on demand instead of being prerendered — the page reads
// the live catalog at request time). The slug list is fail-open:
// getProductSlugsForStaticParams returns [] on any DB failure,
// so the build never fails on this.
export const dynamic = 'force-dynamic';
export const dynamicParams = true;

export async function generateStaticParams(): Promise<
  Array<{ slug: string }>
> {
  return getProductSlugsForStaticParams();
}

export async function generateMetadata({
  params,
}: {
  params: { slug: string };
}): Promise<Metadata> {
  const seo = await getProductSeo(params.slug);
  if (!seo) {
    // Not-found metadata/content for unknown slugs. NOTE (soft-404
    // fix, 2026-11-12): this call alone does NOT set HTTP 404 — a
    // minimal Next 13.5.9 repro proved the loading.tsx shell streams
    // first with status 200 and the inner NotFoundBoundary swallows
    // the error, and the live site returned 200 for unknown slugs
    // with exactly this wiring. The real 404 status comes from the
    // [slug]/layout.tsx existence check, which runs before the
    // loading Suspense boundary. This stays as the content fallback.
    notFound();
  }
  const meta = buildProductMetadata(seo, appConfig.url);
  // Per-product hreflang (Section 2 item 13; L-12 Option B,
  // owner decision 2026-12-01): x-default ONLY, pointing at the
  // product's own canonical URL. There are NO localized routes
  // — language is chosen client-side — so there is no translated
  // version of this product page to declare per language. The
  // old map pointed all 20 languages at this same URL (21
  // "versions" of one page). Per-language hreflang needs
  // localized routes with genuinely translated content first
  // (wave 2 trigger). The canonical URL is unchanged.
  const url = `${appConfig.url}/products/${seo.slug}`;
  const languages: Record<string, string> = { 'x-default': url };
  return {
    ...meta,
    alternates: { canonical: url, languages },
  };
}

export default async function ProductPage({
  params,
}: {
  params: { slug: string };
}) {
  const seo = await getProductSeo(params.slug);
  if (!seo) {
    notFound();
  }

  // CSP Phase 2 nonce (set per request by middleware.ts), same source
  // the root layout uses — the JSON-LD script tag needs it or the
  // strict script-src policy blocks it.
  const nonce = headers().get('x-nonce');

  // Section 15 P1-11: "Prices last checked", rendered SERVER-side
  // from the product row getProductSeo already loaded
  // (products.dataFreshness) — the client component below renders
  // the same fact after its own fetch, but SSR HTML carried no
  // trace of it until now. A stale badge when the last check is
  // older than STALE_PRICE_DAYS (7). Final 100% — F-P2-16: when
  // the row has NO freshness timestamp the page renders an honest
  // "Price age unknown" line instead of hiding the block (the old
  // code rendered nothing, so an unknown age read as fresh).
  // Nothing here is client-side.
  const lastCheckedLabel = formatLastChecked(seo.dataFreshness);
  const pricesStale = isPriceStale(seo.dataFreshness);

  // Section 17, Stage C item 14: honest price-verification label
  // for the shown lowest price — "Verified price — checked <date>"
  // only when a real fetch checked it, "Unverified price —
  // manually entered, not checked live" for manual intake. Never
  // claims "live". Rendered only when a price is actually shown;
  // a missing status reads as unverified, never as verified.
  const verification = priceVerificationLabel(
    normalizePriceVerificationStatus(seo.priceVerificationStatus),
    formatLastChecked(seo.priceVerifiedAt)
  );

  // Final 100% (F-P1-29) — the brief's 5-state price machine, from
  // the same inputs as the verification label above: the cheapest
  // listing's stamp, the product row's freshness as the last
  // check of the price shown. Rendered only when a price is
  // actually shown, next to the verification pill; the reason
  // travels with the label so a historical price can never read
  // as a current live price.
  const priceState = derivePriceState({
    priceVerificationStatus: normalizePriceVerificationStatus(
      seo.priceVerificationStatus
    ),
    priceVerifiedAt: seo.priceVerifiedAt ?? null,
    lastCheckedAt: seo.dataFreshness ?? null,
    hasRecordedPrice: seo.lowestPrice !== null,
    hasLiveSource: null,
  });

  return (
    <>
      <script
        type="application/ld+json"
        nonce={nonce ?? undefined}
        dangerouslySetInnerHTML={{
          __html: buildProductJsonLd(seo, appConfig.url),
        }}
      />
      {lastCheckedLabel ? (
        <div className="container mx-auto max-w-6xl px-4 pt-6">
          <p className="text-sm text-muted-foreground">
            Prices last checked {lastCheckedLabel}
            {pricesStale && (
              <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">
                Stale — prices may be out of date
              </span>
            )}
          </p>
          {seo.lowestPrice !== null && (
            <>
              <p className="mt-1 text-sm text-muted-foreground">
                {verification.tone === 'ok' ? (
                  <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200">
                    {verification.text}
                  </span>
                ) : verification.tone === 'warn' ? (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">
                    {verification.text}
                  </span>
                ) : (
                  verification.text
                )}
              </p>
              <p className="mt-1 text-sm text-muted-foreground">
                Price state: <strong>{priceState.label}</strong> — {priceState.reason}
              </p>
            </>
          )}
        </div>
      ) : (
        // Final 100% — F-P2-16: unknown age used to render NOTHING
        // here — the whole freshness block was hidden, so a product
        // with no recorded check date read as if its price needed
        // no warning at all. Unknown age gets its own honest line.
        <div className="container mx-auto max-w-6xl px-4 pt-6">
          <p className="text-sm text-muted-foreground">
            Price age unknown — no recorded price-check date for this
            product, so the price may be out of date.
          </p>
        </div>
      )}
      <div className="container mx-auto max-w-6xl px-4">
        <ProductTools
          products={[{ slug: seo.slug, name: seo.name, id: seo.id }]}
        />
        {/* Master Tool Integration, Stage 5 — guided journey for
            this product, alongside (not replacing) the Stage-3
            "Tools for this product" block above. */}
        <GuidedJourney productSlug={seo.slug} productId={seo.id} />
      </div>
      {/* Section skeletons (Section 4, item 2): the hero renders from
          server-provided initial data, so this fallback is a safety
          net for a slow client boundary — never a blank area or a
          full-page spinner. */}
      <Suspense
        fallback={
          <div className="container mx-auto max-w-6xl px-4 py-8">
            <ProductHeroSkeleton />
            <div className="mt-8">
              <WhereToBuySkeleton />
            </div>
          </div>
        }
      >
        <ProductDetailClient
          slug={params.slug}
          initialProduct={toInitialProduct(seo)}
          // M-84: affiliate disclosure rendered server-side — the
          // flag comes from server env (same source the merchants
          // API reports), so the note is in SSR HTML, not only
          // after the client fetch.
          initialAffiliateEnabled={isGeoAffiliateEnabled()}
        />
      </Suspense>
    </>
  );
}
