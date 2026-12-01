/**
 * Section 20, §12 #66 — transparent Product Data Quality Score.
 *
 * This is a DATA-quality score, never a product-quality score: it
 * measures how complete, verifiable, and fresh the RECORD about a
 * product is — never whether the product itself is good. The label
 * "Data quality score" must be used everywhere it is shown, and the
 * score is always shown with its breakdown (dimension scores +
 * missing fields), never as a bare number.
 *
 * Why this exists: the only score before it was `confidence_score`
 * (services/pipeline/normalization.ts) — a field-presence count
 * floored at 50, computed nowhere at intake, and fed into the Deal
 * Score and AI ranking as if completeness were product quality
 * (audit §1 P0-5). This scorer replaces nothing by itself (the
 * decoupling is audit §12 #67, another worker's item); it gives
 * admins and the /admin/ai panel a second, honest number that:
 *   - has NO floor (a name-only record scores what it scores);
 *   - is a pure function of stored fields, so it is computed on
 *     read and is always current — there is no stored column to go
 *     stale, and no migration to apply for it;
 *   - names every missing field, so an admin can see exactly what
 *     would raise the score instead of guessing.
 *
 * Dimensions (weights sum to 100):
 *   identity            15 — name / brand / category / description present
 *   spec completeness   20 — stored product_attributes count (bands)
 *   image availability  15 — valid http(s) image_url + product_images rows
 *   price freshness     20 — age of the last price check vs STALE_PRICE_DAYS
 *   merchant listings 10 — listing count + in-stock presence
 *     (FINAL 100%, F-P1-49: labelled "Merchant listings", NOT
 *     "Merchant reliability" — it measures no reliability unless
 *     the caller passes a measured canonical reliability score,
 *     in which case the dimension uses that score instead)
 *   GTIN validity       10 — GTIN present AND GS1 check digit valid
 *   source attribution  10 — price source recorded + verified_at recorded
 *
 * Unknown context (a count the caller could not read) counts as
 * missing, never as present: a dimension the caller cannot prove
 * scores 0 and lists the field as missing. The caller must pass
 * what it actually read — never a guessed count.
 */

import { validateGtin } from '@/lib/gtin';
import { validateImageUrl } from '@/lib/image-url';
import { STALE_PRICE_DAYS, getPriceAgeDays } from '@/lib/price-freshness';
import type { PriceVerificationStatus } from './price-verification';
import {
  derivePriceState,
  type PriceStateResult,
} from '@/lib/verification/price-state';
import {
  isFullyVerified,
  type FullyVerifiedResult,
} from '@/lib/verification/fully-verified';

/** The label to use everywhere this score is shown. */
export const DATA_QUALITY_SCORE_LABEL = 'Data quality score';

/** Minimal product shape the scorer needs — a subset of `Product`
 *  (types/index.ts) so callers can pass a row, a Product, or a
 *  partial test fixture. Every field is optional: missing fields
 *  score 0 in their dimension and are listed as missing. */
export interface QualityScoreProductInput {
  name?: string | null;
  slug?: string | null;
  brand?: string | null;
  category?: string | null;
  description?: string | null;
  imageUrl?: string | null;
  gtin?: string | null;
  /** Recorded model number (migration 055) — null when absent. */
  modelNumber?: string | null;
  priceVerificationStatus?: PriceVerificationStatus | string | null;
  priceVerifiedAt?: string | null;
  /** Fallback "last checked" when no price_history point is known. */
  dataFreshness?: string | null;
  updatedAt?: string | null;
}

/** What the caller actually read about a product beyond its own
 *  row. All optional; null/undefined means "not read" and is
 *  treated as missing (scores 0), never invented. */
export interface QualityScoreContext {
  /** Stored product_attributes rows for the product. */
  specCount?: number | null;
  /**
   * Phase 2 — fraction (0..1) of the category spec template's
   * keys that are stored, from `assessSpecCompleteness`
   * (lib/spec-templates.ts). When the caller computed it, the
   * specs dimension scores coverage × 100 instead of the
   * count bands below; when absent the bands are the fallback.
   * Null = not measured.
   */
  specCoverage?: number | null;
  /** Stored product_images rows for the product. */
  imageCount?: number | null;
  /** merchant_products rows for the product. */
  merchantCount?: number | null;
  /** merchant_products rows in stock for the product. */
  inStockMerchantCount?: number | null;
  /**
   * FINAL 100% (F-P1-49): the CANONICAL merchant-reliability
   * score (0–100, policy scorer — see
   * services/canonical-merchant-reliability.ts) for the
   * product's cheapest / primary merchant, when the caller
   * measured it. When present the merchants dimension uses it;
   * when absent the dimension falls back to the listing-count
   * proxy and SAYS SO in its label. Null = not measured.
   */
  merchantReliabilityScore?: number | null;
  /** merchant_products price_source of the cheapest listing. */
  priceSource?: string | null;
  /**
   * FINAL 100% (F-P1-06) — true when at least one merchant listing
   * is proven to be a real listing (a merchant SKU recorded, not
   * a search URL). Null = not read / unknown → the fully-verified
   * merchant criterion fails closed. Set by
   * getProductQualityContexts (services/admin-products.ts).
   */
  hasRealMerchantListing?: boolean | null;
  /** Newest price_history recorded_at for the product. */
  lastPriceRecordedAt?: string | null;
}

export interface QualityScoreDimension {
  key: string;
  label: string;
  /** Weight of this dimension in the total (weights sum to 100). */
  weight: number;
  /** Dimension score, 0–100. */
  score: number;
  /** Weighted contribution to the total, 0–weight. */
  points: number;
  /** Fields whose absence lowered this dimension (empty = complete). */
  missingFields: string[];
}

export interface ProductQualityScore {
  /** Total, 0–100, weighted sum of the dimensions. NO floor. */
  score: number;
  /** 'good' ≥ 80, 'fair' ≥ 50, else 'poor'. A label, not a verdict. */
  grade: 'good' | 'fair' | 'poor';
  dimensions: QualityScoreDimension[];
  /** Every missing field across dimensions, de-duplicated. */
  missingFields: string[];
  /** The verification status this score was computed against. */
  priceVerificationStatus: PriceVerificationStatus;
  /** Age in whole days of the last price check, or null (unknown). */
  priceAgeDays: number | null;
  /**
   * FINAL 100% (F-P1-29) — the brief's 5-state price machine,
   * derived from the same inputs as this score. Only
   * LIVE_VERIFIED may be shown with live/current wording.
   */
  priceState: PriceStateResult;
  /**
   * FINAL 100% (F-P1-06) — the whole-record fully-verified
   * verdict (lib/verification/fully-verified.ts). False for the
   * whole current catalog — 0/10 have specs, images, GTINs,
   * model numbers, or verified prices — which is the honest
   * state; see `missing` / `reasons` for what would close it.
   */
  fullyVerified: FullyVerifiedResult;
}

export type DataQualityGrade = ProductQualityScore['grade'];

export function dataQualityGrade(score: number): DataQualityGrade {
  if (score >= 80) return 'good';
  if (score >= 50) return 'fair';
  return 'poor';
}

// ---------------------------------------------------------------------------
// Section 21–25, Stage H (H-P2-2) — the 5-state data-quality taxonomy.
//
// THE single label system for a product's data, used identically on
// the public product page and the admin surfaces (admin data-quality
// panel, /admin/products list + detail). Before this, no such system
// existed: "Partially verified" / "Missing information" had 0 hits
// anywhere, and each surface invented its own wording ("Verified"
// badges meant different things on different surfaces).
//
// The states describe the VERIFICATION of the record, not its
// completeness — completeness is the 7-dimension score above. Rules,
// in priority order (first match wins):
//   missing    — no price is recorded at all (no check timestamp AND
//                no merchant listing), so there is nothing to verify.
//   stale      — the price was verified once, but the check has aged
//                past STALE_PRICE_DAYS (7), or its age cannot be
//                proven (verified stamp, no check date recorded).
//   verified   — status 'verified' AND the last check is fresh
//                (age <= STALE_PRICE_DAYS). A price is only ever
//                called verified when a real fetch checked it
//                (services/price-verification.ts).
//   partial    — RETAINED as a state value but UNREACHABLE (Final
//                100% — F-P1-02 / F-P1-04): it used to be earned by
//                field presence alone — a GS1-valid GTIN or any
//                recorded price source (incl. 'manual-intake', i.e.
//                "an admin typed this"). A check digit proves a
//                number is well-formed, not that it belongs to this
//                product, and a recorded source proves a row exists,
//                not that its price was checked — so neither may
//                upgrade a verification label. The label is kept in
//                the type + labels map so stored/older counts keep
//                reading, but getDataQualityState never returns it.
//   unverified — the default: a price is recorded, but it was never
//                checked by a real fetch and nothing else about the
//                record is independently checkable.
// Every state carries a `reason` so a surface can say WHY, not just
// which label — a bare label without its rule is how the old
// "verified" badges went wrong.
// ---------------------------------------------------------------------------

export type DataQualityState =
  | 'verified'
  | 'partial'
  | 'unverified'
  | 'stale'
  | 'missing';

/** Display label for each taxonomy state (one wording, everywhere). */
export const DATA_QUALITY_STATE_LABELS: Record<DataQualityState, string> = {
  verified: 'Verified',
  partial: 'Partially verified',
  unverified: 'Unverified',
  stale: 'Stale',
  missing: 'Missing information',
};

export interface DataQualityStateResult {
  state: DataQualityState;
  /** DATA_QUALITY_STATE_LABELS[state] — the label to render. */
  label: string;
  /** Plain-language rule that produced this state (render it). */
  reason: string;
}

export function getDataQualityState(input: {
  priceVerificationStatus: PriceVerificationStatus | string | null;
  /** Age in whole days of the last price check, or null (unknown). */
  priceAgeDays: number | null;
  /** merchant_products rows for the product (null = not read). */
  merchantCount: number | null;
  /**
   * GTIN present AND GS1 check digit valid. Accepted for
   * call-site compatibility but IGNORED by the state decision
   * (Final 100% F-P1-04): a valid GTIN proves format, never
   * verification, so it must not upgrade the label.
   */
  hasValidGtin: boolean;
  /**
   * A price source is recorded for the cheapest listing.
   * Accepted for call-site compatibility but IGNORED by the
   * state decision (Final 100% F-P1-02): a recorded source
   * proves a row exists, never that its price was checked.
   */
  hasPriceSource: boolean;
}): DataQualityStateResult {
  const status: PriceVerificationStatus =
    input.priceVerificationStatus === 'verified' ||
    input.priceVerificationStatus === 'stale'
      ? input.priceVerificationStatus
      : 'unverified';
  const age = input.priceAgeDays;
  const hasRecordedPrice = age !== null || (input.merchantCount ?? 0) > 0;

  if (!hasRecordedPrice) {
    return {
      state: 'missing',
      label: DATA_QUALITY_STATE_LABELS.missing,
      reason: 'No price is recorded for this product, so there is nothing to verify.',
    };
  }
  if (status === 'stale') {
    return {
      state: 'stale',
      label: DATA_QUALITY_STATE_LABELS.stale,
      reason:
        'The price was verified once, but the check is older than 7 days, so the verification has expired.',
    };
  }
  if (status === 'verified') {
    if (age !== null && age <= STALE_PRICE_DAYS) {
      return {
        state: 'verified',
        label: DATA_QUALITY_STATE_LABELS.verified,
        reason: `The price was checked against merchant data by a real fetch and is current (last checked ${age} day${age === 1 ? '' : 's'} ago).`,
      };
    }
    return {
      state: 'stale',
      label: DATA_QUALITY_STATE_LABELS.stale,
      reason:
        age !== null
          ? `The price was verified, but the check is ${age} days old — older than 7 days, so the verification has expired.`
          : 'The price carries a verified stamp, but no check date is recorded, so its currency cannot be confirmed.',
    };
  }
  // Final 100% — F-P1-02 / F-P1-04: NO `partial` branch. Field
  // presence used to buy "Partially verified" here (a valid GTIN
  // or any recorded price source, incl. 'manual-intake'). Both
  // legs are removed, not re-weighted: a well-formed GTIN proves
  // format, not ownership, and a recorded source proves a row
  // exists, not that its price was checked. An unverified price
  // is unverified, whatever else the record holds. `hasValidGtin`
  // / `hasPriceSource` stay in the input shape (callers already
  // pass them) but no longer affect the state; the 'partial'
  // state value is retained for stored counts only.
  return {
    state: 'unverified',
    label: DATA_QUALITY_STATE_LABELS.unverified,
    reason: 'The price was never checked by a real fetch.',
  };
}

/**
 * GS1 check-digit validation for GTIN-8 / GTIN-12 / GTIN-13 /
 * GTIN-14. Phase 2 — this is a delegate to the single GS1
 * implementation in lib/gtin.ts (the local copy was
 * behavior-identical and is removed so the two cannot drift).
 * A valid check digit proves the number is well-formed, not
 * that the GTIN is registered or belongs to this product — the
 * score calls it "valid format", never "verified GTIN".
 */
export function isValidGtin(value: string | null | undefined): boolean {
  return validateGtin(value).valid;
}

/**
 * True for a valid product image URL.
 *
 * Phase 4 (Audit 3): delegates to the canonical
 * `validateImageUrl` (lib/image-url.ts) — the old local copy was
 * protocol-only, so `http://localhost/x.jpg` scored as a valid
 * image (67/100 image points) while the storage validator
 * rejected it. Scoring and storage now agree on what counts.
 */
export function isValidImageUrl(value: string | null | undefined): boolean {
  if (typeof value !== 'string' || value.trim() === '') return false;
  return validateImageUrl(value).valid;
}

function hasText(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function dimension(
  key: string,
  label: string,
  weight: number,
  score: number,
  missingFields: string[]
): QualityScoreDimension {
  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  return {
    key,
    label,
    weight,
    score: clamped,
    points: Math.round((clamped * weight) / 100),
    missingFields,
  };
}

/**
 * Compute the transparent data-quality breakdown for one product.
 * Pure function — no DB, no network, no clock except the `now`
 * parameter (default: now), so tests can pin the freshness
 * dimension. The total is the weighted sum of the dimensions with
 * NO floor: a record with only a name scores in the teens, and
 * that is the honest number.
 */
export function computeProductQualityScore(
  product: QualityScoreProductInput,
  context: QualityScoreContext = {},
  now: Date = new Date()
): ProductQualityScore {
  const dimensions: QualityScoreDimension[] = [];

  // Identity (15): name / brand / category / description.
  {
    const missing: string[] = [];
    let points = 0;
    if (hasText(product.name)) points += 5;
    else missing.push('name');
    if (hasText(product.brand)) points += 4;
    else missing.push('brand');
    if (hasText(product.category)) points += 3;
    else missing.push('category');
    if (hasText(product.description)) points += 3;
    else missing.push('description');
    dimensions.push(dimension('identity', 'Identity', 15, (points / 15) * 100, missing));
  }

  // Spec completeness (20): template coverage when the caller
  // computed it, count bands as the fallback. The template set
  // (lib/spec-templates.ts) covers 10 categories, so a product
  // with 3 of 10 required keys scores 30 — not 70 for "3 specs"
  // — and a product with all required keys scores 100. When no
  // coverage was measured the old bands apply (0 → 0, 1–2 → 40,
  // 3–5 → 70, 6+ → 100).
  {
    const count = context.specCount ?? null;
    const coverage = context.specCoverage ?? null;
    const missing: string[] = [];
    let score: number;
    if (coverage !== null && coverage !== undefined) {
      const clamped = Math.max(0, Math.min(1, coverage));
      score = Math.round(clamped * 100);
      if (clamped === 0) missing.push('specs');
      else if (clamped < 1) missing.push('more specs');
    } else if (count === null || count <= 0) {
      score = 0;
      missing.push('specs');
    } else if (count <= 2) {
      score = 40;
      missing.push('more specs');
    } else if (count <= 5) {
      score = 70;
      missing.push('more specs');
    } else {
      score = 100;
    }
    dimensions.push(dimension('specs', 'Spec completeness', 20, score, missing));
  }

  // Image availability (15): valid image_url + gallery rows.
  {
    const missing: string[] = [];
    let score = 0;
    if (isValidImageUrl(product.imageUrl)) score += 67;
    else missing.push('image URL');
    const imageCount = context.imageCount ?? null;
    if (imageCount !== null && imageCount > 0) score += 33;
    else missing.push('product images');
    dimensions.push(dimension('images', 'Image availability', 15, score, missing));
  }

  // Price freshness (20): age of the newest price check —
  // price_history recorded_at first, then price_verified_at, then
  // the product row's data_freshness stamp. Unknown age scores 0:
  // "not stale" is not "fresh" (see lib/price-freshness.ts).
  let priceAgeDays: number | null = null;
  {
    const missing: string[] = [];
    const lastCheck =
      context.lastPriceRecordedAt ?? product.priceVerifiedAt ?? product.dataFreshness ?? null;
    priceAgeDays = getPriceAgeDays(lastCheck, now);
    let score: number;
    if (priceAgeDays === null) {
      score = 0;
      missing.push('recent price check');
    } else if (priceAgeDays <= STALE_PRICE_DAYS) {
      score = 100;
    } else if (priceAgeDays <= 30) {
      score = 50;
      missing.push('recent price check');
    } else {
      score = 20;
      missing.push('recent price check');
    }
    dimensions.push(dimension('priceFreshness', 'Price freshness', 20, score, missing));
  }

  // Merchant listings (10): FINAL 100% (F-P1-49) — this
  // dimension was labelled "Merchant reliability" but measured
  // only listing count + in-stock presence: it called neither
  // reliability scorer. It is now labelled honestly, and REWIRED
  // when the caller passes a measured canonical reliability
  // score (context.merchantReliabilityScore): then the score IS
  // the measured reliability. Otherwise the listing-count proxy
  // still applies, under the honest label "Merchant listings
  // (count only — not measured reliability)".
  {
    const missing: string[] = [];
    const merchantCount = context.merchantCount ?? null;
    const inStock = context.inStockMerchantCount ?? null;
    const measured = context.merchantReliabilityScore ?? null;
    let score: number;
    let label = 'Merchant listings (count only — not measured reliability)';
    if (measured !== null && Number.isFinite(measured)) {
      score = Math.max(0, Math.min(100, Math.round(measured)));
      label = 'Merchant reliability (measured)';
      if (score < 100) missing.push('measured merchant reliability');
    } else if (merchantCount === null || merchantCount <= 0) {
      score = 0;
      missing.push('merchant listings');
    } else if (merchantCount >= 2 && (inStock ?? 0) > 0) {
      score = 100;
    } else if ((inStock ?? 0) > 0) {
      score = 60;
      missing.push('second merchant listing');
    } else {
      score = 30;
      missing.push('in-stock merchant listing');
    }
    dimensions.push(dimension('merchants', label, 10, score, missing));
  }

  // GTIN validity (10): present AND GS1 check digit valid.
  {
    const missing: string[] = [];
    let score: number;
    if (!hasText(product.gtin)) {
      score = 0;
      missing.push('GTIN');
    } else if (isValidGtin(product.gtin)) {
      score = 100;
    } else {
      score = 0;
      missing.push('valid GTIN');
    }
    dimensions.push(dimension('gtin', 'GTIN validity', 10, score, missing));
  }

  // Source attribution (10): price source recorded + verified_at.
  {
    const missing: string[] = [];
    let score = 0;
    if (hasText(context.priceSource)) score += 50;
    else missing.push('price source');
    if (hasText(product.priceVerifiedAt)) score += 50;
    else missing.push('price verified date');
    dimensions.push(dimension('attribution', 'Source attribution', 10, score, missing));
  }

  const total = dimensions.reduce((sum, d) => sum + d.points, 0);
  const missingFields = [...new Set(dimensions.flatMap((d) => d.missingFields))];
  const status: PriceVerificationStatus =
    product.priceVerificationStatus === 'verified' ||
    product.priceVerificationStatus === 'stale'
      ? product.priceVerificationStatus
      : 'unverified';

  // FINAL 100% (F-P1-29) — the brief's 5-state price machine,
  // derived from the same inputs as this score. A price is
  // "recorded" when a merchant listing exists or a price_history
  // point was read; data_freshness alone is a product-row stamp,
  // not a price record, so it never counts here.
  const hasRecordedPrice =
    (context.merchantCount ?? 0) > 0 || context.lastPriceRecordedAt != null;
  const priceState = derivePriceState({
    priceVerificationStatus: status,
    priceVerifiedAt: product.priceVerifiedAt ?? null,
    priceAgeDays,
    hasRecordedPrice,
    // The scorer does not know whether a live source can check
    // this price right now — unknown, never guessed.
    hasLiveSource: null,
    now,
  });

  // FINAL 100% (F-P1-06) — the whole-record fully-verified
  // verdict. Unknown context fails closed (a count the caller
  // did not read counts as missing), so a caller that passes no
  // context gets fullyVerified: false with the reasons — never a
  // pass on evidence nobody read.
  const fullyVerified = isFullyVerified({
    name: product.name,
    brand: product.brand,
    category: product.category,
    description: product.description,
    modelNumber: product.modelNumber ?? null,
    gtin: product.gtin,
    imageUrl: product.imageUrl,
    priceVerificationStatus: status,
    priceVerifiedAt: product.priceVerifiedAt ?? null,
    priceAgeDays,
    specCount: context.specCount ?? null,
    imageCount: context.imageCount ?? null,
    merchantCount: context.merchantCount ?? null,
    hasRealMerchantListing: context.hasRealMerchantListing ?? null,
    hasPriceSource: hasText(context.priceSource),
    now,
  });

  return {
    score: total,
    grade: dataQualityGrade(total),
    dimensions,
    missingFields,
    priceVerificationStatus: status,
    priceAgeDays,
    priceState,
    fullyVerified,
  };
}
