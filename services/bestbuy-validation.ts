/**
 * Phase 5.5 (Task E) — Best Buy first-product validation.
 *
 * Pure functions, no DB, no network. Fixtures only, never a live
 * call: the Best Buy API key is still owner-gated, so everything
 * here validates what the provider and the link step already
 * produce, before it can enter the pipeline.
 *
 * Three validators, one mapping:
 *
 * 1. Response envelopes (`validateBestBuySearchEnvelope` /
 *    `validateBestBuyFetchEnvelope`) — a Best Buy response must
 *    be a JSON object carrying a `products` list (search) or a
 *    single product object (fetch, wrapped or bare). A top-level
 *    array, a scalar, or a `products` that is not a list is a
 *    malformed response: the provider throws ProviderFetchError,
 *    never a silent null ("not found") or an empty success.
 *    Individual rows that cannot map are still dropped by
 *    `toRawProduct` (counted in `dropped`), not by the envelope.
 *
 * 2. Candidates (`validateBestBuyCandidate`) — a row that is
 *    scored for linking must be a product this path can ever
 *    verify: a numeric Best Buy SKU, a non-empty name, a finite
 *    positive price, currency USD (Best Buy is a US catalogue —
 *    the provider hardcodes USD, so any other currency means the
 *    row did not come from this provider's mapping), and, when a
 *    URL is present, a Best Buy product page. The link step
 *    drops invalid candidates before scoring; an invalid
 *    candidate can never be linked, and therefore can never
 *    become verified automatically.
 *
 * 3. Gate input (`gateInputFromBestBuyProduct`) — maps a
 *    validated Best Buy row onto the 9-point verification gate's
 *    input (`lib/verification/verification-gate.ts`) so every
 *    leg is reachable from the Best Buy path in tests. The
 *    source is always `'merchant-feed'` (the DB enum has only
 *    three values and no `'best-buy'` one); the observation and
 *    verification times are passed in and never defaulted to
 *    "now" — a caller that does not know the fetch time passes
 *    null and the current-price leg refuses, correctly.
 */

import { isCurrencyCode } from '@/lib/currency-converter';
import { validateMerchantSku } from '@/lib/verification/merchant-sku';
import { validateMerchantUrl } from '@/lib/verification/merchant-url';
import type { VerificationGateInput } from '@/lib/verification/verification-gate';
import type { RawProductData } from './providers/types';

/** Best Buy is a US catalogue: every price it reports is USD. */
export const BESTBUY_CURRENCY = 'USD';

/** The `retailers` slug for Best Buy (the provider key is 'bestbuy'). */
export const BESTBUY_RETAILER_SLUG = 'best-buy';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate a Best Buy search response envelope: a JSON object
 * with a `products` list. Returns the list, or the reason the
 * response is malformed.
 */
export function validateBestBuySearchEnvelope(body: unknown):
  | { ok: true; products: unknown[] }
  | { ok: false; reason: string } {
  if (!isPlainObject(body)) {
    return { ok: false, reason: 'response body is not a JSON object' };
  }
  const products = body.products;
  if (!Array.isArray(products)) {
    return { ok: false, reason: 'response has no products list' };
  }
  return { ok: true, products };
}

/**
 * Validate a Best Buy single-SKU fetch envelope: a JSON object
 * that is either the product itself or a wrapped
 * `{ products: [...] }` shape (tolerated defensively). Returns
 * the product object (possibly undefined for an empty wrap —
 * the caller reads that as not-found), or the reason the
 * response is malformed.
 */
export function validateBestBuyFetchEnvelope(body: unknown):
  | { ok: true; item: unknown }
  | { ok: false; reason: string } {
  if (!isPlainObject(body)) {
    return { ok: false, reason: 'response body is not a JSON object' };
  }
  if ('products' in body) {
    const products = body.products;
    if (!Array.isArray(products)) {
      return { ok: false, reason: 'response has no products list' };
    }
    return { ok: true, item: products[0] };
  }
  return { ok: true, item: body };
}

export interface BestBuyCandidateValidation {
  valid: boolean;
  /** Human-readable reason when invalid, otherwise null. */
  reason: string | null;
}

/**
 * Validate one Best Buy candidate before it may be scored for
 * linking. Rejects: a malformed/empty SKU, a missing name, a
 * non-positive / non-finite / missing price, a non-USD or
 * unknown currency, and a present-but-off-host URL. A missing
 * URL is allowed here (the gate's product-url leg is what
 * refuses a product with no URL at verification time).
 */
export function validateBestBuyCandidate(product: RawProductData): BestBuyCandidateValidation {
  const skuCheck = validateMerchantSku('bestbuy', product.externalId);
  if (!skuCheck.valid) {
    return { valid: false, reason: `invalid-sku: ${skuCheck.reason ?? 'the merchant SKU is not valid.'}` };
  }
  if (typeof product.name !== 'string' || product.name.trim() === '') {
    return { valid: false, reason: 'missing-name: the candidate has no product name.' };
  }
  if (typeof product.price !== 'number' || !Number.isFinite(product.price) || product.price <= 0) {
    return { valid: false, reason: 'invalid-price: no positive price was observed.' };
  }
  const currency =
    typeof product.currency === 'string' ? product.currency.trim().toUpperCase() : '';
  if (currency !== BESTBUY_CURRENCY || !isCurrencyCode(currency)) {
    return {
      valid: false,
      reason: `invalid-currency: "${product.currency ?? 'none'}" is not USD — Best Buy prices are USD.`,
    };
  }
  if (product.url !== undefined && product.url !== null) {
    const urlCheck = validateMerchantUrl('bestbuy', product.url);
    if (!urlCheck.valid) {
      return { valid: false, reason: `invalid-url: ${urlCheck.reason ?? 'the product URL is not valid.'}` };
    }
  }
  return { valid: true, reason: null };
}

export interface BestBuyGateInputOptions {
  /** ISO time the price was observed from Best Buy (the fetch time). Null when never fetched. */
  priceObservedAt?: string | null;
  /** ISO time the product would be stamped verified at. */
  verifiedAt?: string | null;
}

/**
 * Map a validated Best Buy row onto the 9-point gate's input.
 * The image leg reads the first image; the model-or-gtin leg
 * reads the model number / GS1-validated GTIN the provider
 * recorded. Times are the caller's responsibility (see the
 * module header): nothing here invents a fetch time.
 */
export function gateInputFromBestBuyProduct(
  product: RawProductData,
  options: BestBuyGateInputOptions = {}
): VerificationGateInput {
  return {
    name: product.name ?? null,
    brand: product.brand ?? null,
    modelNumber: product.modelNumber ?? null,
    gtin: product.gtin ?? null,
    source: 'merchant-feed',
    retailerSlug: BESTBUY_RETAILER_SLUG,
    url: product.url ?? null,
    sku: product.externalId ?? null,
    price: typeof product.price === 'number' ? product.price : null,
    priceObservedAt: options.priceObservedAt ?? null,
    currency: product.currency ?? null,
    verifiedAt: options.verifiedAt ?? null,
    imageUrl: product.images?.[0] ?? null,
  };
}
