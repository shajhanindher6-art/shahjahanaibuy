/**
 * Phase 2 — merchant SKU format validation.
 *
 * Pure functions, no DB, no network.
 *
 * Until now `RawProductData.externalId` was trusted verbatim as
 * the merchant SKU by every provider and by ingestion — the
 * verification standard's "real merchant SKU" leg had no
 * validator at all. Best Buy SKUs are numeric, Walmart item ids
 * are numeric; a row carrying `SKU-123` or an empty id from
 * either of those APIs is a malformed row, not a listing.
 *
 * eBay item ids, CJ feed ids and DHGate ids have no public
 * format rule (eBay's own ids vary; a CJ feed id is the
 * advertiser's product id, not a SKU at all) — for those the
 * only honest rule is "non-empty". Unknown retailers have no
 * rule (`ruleApplied: false`); the check passes vacuously
 * rather than inventing a format for a merchant nobody has
 * mapped yet.
 *
 * A failed check means the row cannot honestly become a product
 * for that merchant — callers skip the row, never store the id
 * as if it were a real SKU.
 */

export interface MerchantSkuValidation {
  valid: boolean;
  /** Human-readable reason when invalid, otherwise null. */
  reason: string | null;
  /** False when no rule exists for this retailer. */
  ruleApplied: boolean;
}

/** Retailers whose SKUs are digits-only. */
const NUMERIC_SKU_RETAILERS = new Set(['bestbuy', 'walmart']);

/** Retailers with no public SKU format — non-empty is the only rule. */
const NON_EMPTY_SKU_RETAILERS = new Set(['ebay', 'cj', 'dhgate']);

function canonicalRetailerSlug(retailerSlug: string): string {
  return retailerSlug.toLowerCase().replace(/-/g, '').trim();
}

/**
 * Validate a merchant SKU / external id against its merchant's
 * format rule. Returns `{ valid: true }` for unknown retailers
 * (no rule) and for ids that pass; `{ valid: false, reason }`
 * otherwise.
 */
export function validateMerchantSku(
  retailerSlug: string | null | undefined,
  sku: string | number | null | undefined
): MerchantSkuValidation {
  const slug = canonicalRetailerSlug(retailerSlug ?? '');
  if (sku == null || String(sku).trim() === '') {
    return { valid: false, reason: 'SKU is empty', ruleApplied: true };
  }
  const value = String(sku).trim();
  if (NUMERIC_SKU_RETAILERS.has(slug)) {
    if (!/^\d+$/.test(value)) {
      return {
        valid: false,
        reason: `${slug} SKUs are numeric (digits only), got "${value}"`,
        ruleApplied: true,
      };
    }
    return { valid: true, reason: null, ruleApplied: true };
  }
  if (NON_EMPTY_SKU_RETAILERS.has(slug)) {
    return { valid: true, reason: null, ruleApplied: true };
  }
  return { valid: true, reason: null, ruleApplied: false };
}
