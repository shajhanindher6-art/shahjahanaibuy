/**
 * Phase 2 — the 9-point verification gate (write path).
 *
 * Pure functions, no DB, no network.
 *
 * The read-side verdict already exists
 * (lib/verification/fully-verified.ts: 9 criteria, display only),
 * but nothing on the WRITE path checked a product before it was
 * stamped verified — `markProductVerified` (services/price-
 * verification.ts) only requires a parseable time and a source
 * other than manual-intake. A product could be stamped verified
 * with a wrong-host URL, a malformed SKU, an assumed currency
 * or a price nobody observed recently.
 *
 * This gate is the write-path counterpart: it assesses the nine
 * legs of the Phase 2 verification standard (§7) — correct
 * identity, genuine merchant listing, valid product URL, real
 * merchant SKU, current price, currency, verification timestamp,
 * image where available, model number or GTIN where available —
 * and reports which legs pass, which required legs are missing,
 * and which optional legs are only warnings.
 *
 * Wiring (done in Phase 3, not Phase 2): the gate runs INSIDE
 * `markProductVerified` (services/price-verification.ts), which
 * assembles the legs from the live rows and stamps only when
 * `ready` is true — callers get the gate without calling it
 * separately. Production callers: services/ebay-refresh.ts,
 * services/pipeline-refresh.ts, app/api/v1/admin/intake/route.ts.
 * The gate does not change `markProductVerified`'s signature.
 */

import { validateGtin } from '@/lib/gtin';
import { validateImageUrl } from '@/lib/image-url';
import { isCurrencyCode } from '@/lib/currency-converter';
import { getFreshnessStatus } from '@/lib/price-freshness';
import { validateMerchantUrl } from './merchant-url';
import { validateMerchantSku } from './merchant-sku';
import { isMerchantPriceSource } from './price-source';

export interface VerificationGateInput {
  name?: string | null;
  brand?: string | null;
  modelNumber?: string | null;
  gtin?: string | null;
  /** DB price source (e.g. 'merchant-feed', 'ebay-browse-api', 'manual-intake'). */
  source?: string | null;
  retailerSlug?: string | null;
  url?: string | null;
  sku?: string | null;
  price?: number | null;
  /** ISO timestamp of when the price was observed from the merchant. */
  priceObservedAt?: string | null;
  currency?: string | null;
  /** ISO timestamp the product would be stamped verified at. */
  verifiedAt?: string | null;
  imageUrl?: string | null;
}

export interface VerificationLeg {
  key: string;
  label: string;
  /** False when the leg is a "where available" leg (warning, not a blocker). */
  required: boolean;
  passed: boolean;
  reason: string;
}

export interface VerificationGateResult {
  /** True when every required leg passes. */
  ready: boolean;
  /** Keys of the required legs that failed. */
  missingLegs: string[];
  /** Keys of the optional ("where available") legs that failed. */
  warnings: string[];
  legs: VerificationLeg[];
}

function isNonEmpty(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Assess a product against the 9-point verification standard.
 * `now` is injectable for tests; defaults to the current time.
 */
export function assessVerificationReadiness(
  input: VerificationGateInput,
  now: Date = new Date()
): VerificationGateResult {
  const legs: VerificationLeg[] = [];

  // 1. Correct identity — a name and a brand identify the product.
  legs.push({
    key: 'identity',
    label: 'Correct identity',
    required: true,
    passed: isNonEmpty(input.name) && isNonEmpty(input.brand),
    reason:
      isNonEmpty(input.name) && isNonEmpty(input.brand)
        ? 'Name and brand are recorded.'
        : 'Name and brand are both required to identify the product.',
  });

  // 2. Genuine merchant listing — the price came from a merchant
  // source, never from manual intake.
  legs.push({
    key: 'merchant-listing',
    label: 'Genuine merchant listing',
    required: true,
    passed: isMerchantPriceSource(input.source),
    reason: isMerchantPriceSource(input.source)
      ? `Price source "${input.source}" is a merchant source.`
      : `Price source "${input.source ?? 'none'}" is not a merchant source.`,
  });

  // 3. Valid product URL — a product page on the merchant's own host.
  const urlCheck = validateMerchantUrl(input.retailerSlug ?? '', input.url ?? '');
  legs.push({
    key: 'product-url',
    label: 'Valid product URL',
    required: true,
    passed: urlCheck.valid,
    reason: urlCheck.valid
      ? 'The product URL is a product page on the merchant host.'
      : (urlCheck.reason ?? 'The product URL is not valid.'),
  });

  // 4. Real merchant SKU — the id passes the merchant's format rule.
  const skuCheck = validateMerchantSku(input.retailerSlug ?? '', input.sku ?? '');
  legs.push({
    key: 'merchant-sku',
    label: 'Real merchant SKU',
    required: true,
    passed: skuCheck.valid,
    reason: skuCheck.valid
      ? 'The merchant SKU passes the merchant format rule.'
      : (skuCheck.reason ?? 'The merchant SKU is not valid.'),
  });

  // 5. Current price — a positive price observed within the
  // freshness window (STALE_PRICE_DAYS). An unknown observation
  // time is not a current price.
  const freshness = getFreshnessStatus(input.priceObservedAt ?? null, now).status;
  const priceOk =
    typeof input.price === 'number' && Number.isFinite(input.price) && input.price > 0;
  legs.push({
    key: 'current-price',
    label: 'Current price',
    required: true,
    passed: priceOk && freshness === 'fresh',
    reason: !priceOk
      ? 'No positive price is recorded.'
      : freshness === 'fresh'
        ? 'The price is positive and was observed within the freshness window.'
        : freshness === 'stale'
          ? 'The price was observed, but it is stale.'
          : 'The price has no recorded observation time.',
  });

  // 6. Currency — a supported ISO code, never assumed.
  legs.push({
    key: 'currency',
    label: 'Currency',
    required: true,
    passed: isCurrencyCode(input.currency ?? ''),
    reason: isCurrencyCode(input.currency ?? '')
      ? `Currency "${(input.currency ?? '').toUpperCase()}" is a supported code.`
      : `Currency "${input.currency ?? 'none'}" is not a supported code.`,
  });

  // 7. Verification timestamp — parseable, and not in the future.
  const verifiedMs = input.verifiedAt ? new Date(input.verifiedAt).getTime() : NaN;
  const verifiedOk = Number.isFinite(verifiedMs) && verifiedMs <= now.getTime();
  legs.push({
    key: 'verification-timestamp',
    label: 'Verification timestamp',
    required: true,
    passed: verifiedOk,
    reason: verifiedOk
      ? 'The verification timestamp is parseable and not in the future.'
      : !Number.isFinite(verifiedMs)
        ? 'No parseable verification timestamp.'
        : 'The verification timestamp is in the future.',
  });

  // 8. Image where available — a valid image URL when one is
  // recorded. Absence is a warning, not a blocker.
  const imageOk =
    isNonEmpty(input.imageUrl) && validateImageUrl(input.imageUrl ?? '').valid;
  legs.push({
    key: 'image',
    label: 'Image',
    required: false,
    passed: imageOk,
    reason: imageOk
      ? 'A valid image URL is recorded.'
      : 'No valid image URL is recorded.',
  });

  // 9. Model number or GTIN where available — a GS1-valid GTIN
  // or a recorded model number. Absence is a warning, not a blocker.
  const gtinOk = isNonEmpty(input.gtin) && validateGtin(input.gtin ?? '').valid;
  const modelOk = isNonEmpty(input.modelNumber);
  legs.push({
    key: 'model-or-gtin',
    label: 'Model number or GTIN',
    required: false,
    passed: gtinOk || modelOk,
    reason:
      gtinOk || modelOk
        ? 'A valid GTIN or a model number is recorded.'
        : 'No valid GTIN and no model number are recorded.',
  });

  const missingLegs = legs.filter((leg) => leg.required && !leg.passed).map((leg) => leg.key);
  const warnings = legs.filter((leg) => !leg.required && !leg.passed).map((leg) => leg.key);
  return { ready: missingLegs.length === 0, missingLegs, warnings, legs };
}
