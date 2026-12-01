/**
 * API v1 product detail endpoint.
 * GET /api/v1/products/[slug] — fetch a single product by slug with its images.
 */

import type { NextRequest } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { apiSuccess, notFound, internalError } from '@/lib/api/responses';
import { logApiRequest, rateLimitResponse, getClientIp } from '@/lib/api/middleware';
import {
  getCachedProductBySlug,
  getProductImages,
  getProductAttributes,
  getProductVariants,
} from '@/services/products';
import { getProductRepairability } from '@/services/repairability';
import { getProductEndurance } from '@/services/hardware-endurance';
import { getProductPhysical } from '@/services/physical-attributes';
import { getProductRecordedOverrides } from '@/services/recorded-overrides';
import { getProductGlobalReadiness } from '@/services/global-readiness';
import {
  getProductDimensions,
  getProductModelUrl,
  getProductAuthenticity,
  getProductSupplyChain,
} from '@/services/product-dimensions';

import { logApiError } from '@/lib/api/error-logging';
import { computeProductQualityScore } from '@/services/product-quality-score';
import { getProductQualityContexts } from '@/services/admin-products';
import { assessSpecCompleteness } from '@/lib/spec-templates';
import { assessIdentityPrecision } from '@/lib/model-identity';
// Section 14, Chunk 1 — live per-request data: never statically prerendered.
export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  { params }: { params: { slug: string } }
) {
  logApiRequest(request, { endpoint: 'products.detail', slug: params.slug });
  // Rate limit: 120 requests/min per IP (see docs/rate-limits.md).
  const limited = await rateLimitResponse(`products.slug:${getClientIp(request)}`, 120);
  if (limited) return limited;

  try {
    const supabase = await createSupabaseServerClient();
    const product = await getCachedProductBySlug(supabase, params.slug);

    if (!product) {
      return notFound('Product not found');
    }

    // Structured specs (product_attributes) are fetched alongside the
    // images. getProductAttributes is fail-safe — it returns [] when
    // the table is missing, RLS blocks the read, or the product simply
    // has no seeded rows — so a product without specs still renders
    // exactly as before, with only the base Brand/Category/GTIN rows.
    // Option 16/17: repairability + endurance are separate fail-safe
    // reads — they return nulls when migrations 019/020 have not been
    // run yet, so the product still loads and the page shows honest
    // empty states. Option 18: physical attributes are the same
    // pattern (nulls until migration 021 runs). Option 19: recorded
    // overrides are the same pattern (nulls until migration 022 runs).
    // Option 20: global readiness is the same pattern (nulls until
    // migration 023 runs). Section 6: dimensions / model URL /
    // authenticity / supply chain are the same pattern (nulls until
    // migration 033 runs). Section 20, #8: variants ride the same
    // pattern — getProductVariants is fail-safe (returns [] on any
    // failure) and the detail page renders a variant selector ONLY
    // when the array is non-empty. 0 variant rows live today, so
    // the field is [] and nothing new renders — the wiring is the
    // fix, not the data.
    const [images, attributes, variants, repairability, endurance, physical, recorded, globalReadiness, dimensions, modelUrl, authenticity, supplyChain, qualityContexts] =
      await Promise.all([
        getProductImages(supabase, product.id),
        getProductAttributes(supabase, product.id),
        getProductVariants(supabase, product.id),
        getProductRepairability(supabase, product.id),
        getProductEndurance(supabase, product.id),
        getProductPhysical(supabase, product.id),
        getProductRecordedOverrides(supabase, product.id),
        getProductGlobalReadiness(supabase, product.id),
        getProductDimensions(supabase, product.id),
        getProductModelUrl(supabase, product.id),
        getProductAuthenticity(supabase, product.id),
        getProductSupplyChain(supabase, product.id),
        getProductQualityContexts(supabase, [product.id]),
      ]);

    // Dimensions are null (not an all-null object) when nothing is
    // recorded, so consumers can treat null as "no size data".
    const dimensionsOut =
      dimensions.lengthCm === null && dimensions.widthCm === null && dimensions.heightCm === null
        ? null
        : dimensions;

    // Sections 21–25, Stage H (H-P2-3) — the public page no
    // longer shows the field-presence "confidence" count as a
    // percentage. The 7-dimension data-quality score is computed
    // here, server-side, from the product row + the context reads
    // (specs / images / merchants / newest price point); a
    // dimension with no data scores 0 in that dimension, never a
    // guessed value. `merchantSourceMissing` (migration 045
    // unapplied) rides along so the page can say the score may
    // understate instead of showing a bare number (H-P2-4).
    // Phase 2 — spec completeness is computed FIRST so the
    // data-quality scorer can use template coverage (the fraction
    // of the category template's keys stored) instead of the raw
    // spec count bands. Coverage is passed only when a template
    // exists for the category; template-less categories keep the
    // count bands, so a product with specs never scores 0 for
    // having no template.
    const specCompleteness = assessSpecCompleteness(
      product.category,
      attributes.map((a) => a.key)
    );
    const qualityContext = qualityContexts.contexts.get(product.id) ?? {};
    const dataQuality = {
      ...computeProductQualityScore(product, {
        ...qualityContext,
        ...(specCompleteness.hasTemplate
          ? { specCoverage: specCompleteness.coverage }
          : {}),
      }),
      merchantSourceMissing: qualityContexts.merchantSourceMissing,
    };

    // FINAL 100%, F-P1-09 / F-P1-27 — spec completeness and
    // identity precision ride the detail response so the product
    // page can flag them honestly: which required spec keys are
    // missing (never silently dropped), and whether the name is
    // a family name rather than one buyable model. Both are
    // computed from recorded rows only — a missing model number
    // is flagged, never guessed.
    const identityPrecision = assessIdentityPrecision({
      name: product.name,
      modelNumber: product.modelNumber ?? null,
    });

    return apiSuccess({ ...product, images, attributes, variants, repairability, endurance, physical, recorded, globalReadiness, dimensions: dimensionsOut, modelUrl, authenticity, supplyChain, dataQuality, specCompleteness, identityPrecision });
  } catch (err) {
    logApiError(err, { request, route: 'products', status: 500 });
    return internalError('Failed to fetch product');
  }
}
