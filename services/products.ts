/**
 * Product data access service.
 * Reads from the `products`, `product_images`, `product_variants`,
 * `product_attributes`, and `product_tags` tables.
 *
 * All functions accept an `AnySupabaseClient` so they work with both the
 * browser (anon, RLS-enforced) and server (service role) clients.
 *
 * Database snake_case columns are mapped to camelCase TypeScript properties
 * in every return type.
 */

import type { AnySupabaseClient } from '@/lib/supabase/types';
import { swrGet, cacheKey } from '@/lib/cache';
import { logger } from '@/lib/config/logger';
import { discountPercent } from '@/lib/deal-math';
import { getFxRates, type FxRateSet, type FxSource } from '@/services/fx-rates';
import { resolveListingCurrency } from '@/services/refresh-currency';
import type { CurrencyCode } from '@/services/currency';
import { EXCLUDED_SLUGS } from '@/lib/public-products';
import type { Product, ProductImage } from '@/types';
import { derivePriceState } from '@/lib/verification/price-state';
import { escapeLike } from '@/services/admin';
import {
  normalizePriceVerificationStatus,
  normalizePriceSource,
  normalizeProductStatus,
  PUBLISHED_PRODUCT_STATUS,
  type PriceVerificationStatus,
  type PriceSource,
} from '@/services/price-verification';
import type {
  ProductVariant,
  ProductAttribute,
  Category,
  Tag,
} from '@/types/catalog';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ProductListOptions {
  page?: number;
  pageSize?: number;
  category?: string;
  brand?: string;
  search?: string;
  /**
   * Sort key. Default 'newest' (created_at desc, the historical
   * order). 'price' sorts by the lowest FX-estimated USD
   * comparison (see getLowestMerchantPrices) — an APPROXIMATE
   * cross-currency sort key only, never a retailer price; a
   * product with no estimate sorts last. 'name' sorts by product
   * name. There is deliberately NO Deal Score sort: the score is
   * 100/100 for every product today (calculateDiscountProbability
   * returns 0 with <5 price points), so it would sort nothing.
   */
  sort?: 'newest' | 'price' | 'name';
  /** Sort direction. Default 'desc' for newest, 'asc' otherwise. */
  order?: 'asc' | 'desc';
}

/**
 * H-06 Consolidated Currency & Retailer Hardening (Task 1 + Task 3),
 * owner-approved rule:
 *   1. Show the cheapest retailer separately for each original currency.
 *   2. Optionally show an FX-estimated USD comparison marked clearly
 *      with "≈".
 *   3. Display FX source and feed date wherever estimated conversion
 *      is shown.
 *   4. Never overwrite or misrepresent the original retailer
 *      price/currency.
 *   5. If currency is unknown or FX data is missing/stale/invalid,
 *      suppress the estimated comparison. Never guess.
 *
 * The old shape had ONE bare `price: number` chosen by sorting raw
 * prices across mixed currencies — €90 "beat" $100 while converting
 * above it. That field is gone: there is no single cheapest price
 * across currencies any more. Consumers must render one cheapest
 * row per currency from `cheapestByCurrency`, and may render the
 * FX estimate only with its "≈" + source + feed-date labelling.
 * Consumers that still read `.price` will fail TypeScript until
 * the follow-up consumer task updates them — that is expected
 * mid-batch, not a regression to paper over with casts or `any`.
 */

/**
 * Why an FX estimate is suppressed. Present only when
 * `estimatedUsd` is null, so a missing estimate is always
 * explainable and never silently a zero.
 * - 'fx-unavailable': the FX rate set could not be obtained at all.
 * - 'fx-stale': the live feed's `fetchedAt` is older than
 *   `FX_ESTIMATE_STALE_AFTER_MS` (or unparseable) — fail closed.
 * - 'unsupported-currency': no finite positive rate exists for
 *   this currency in the rate set.
 * - 'unknown-currency': the row carried a `currency_id` no
 *   `currencies` row explains, so the true currency is unknown
 *   and no conversion may be derived from it.
 */
export type FxEstimateSuppressedReason =
  | 'fx-unavailable'
  | 'fx-stale'
  | 'unsupported-currency'
  | 'unknown-currency';

/**
 * The cheapest in-stock listing for one product in ONE currency.
 * `price` is the ORIGINAL recorded price in `currencyCode` — never
 * converted, never overwritten. `discountPercent` is computed from
 * this same row's `compareAtPrice` only, so it is always
 * within-currency (the row's compare-at price is recorded in the
 * row's own currency).
 */
export interface CheapestPriceInCurrency {
  /**
   * Resolved 3-letter code for this entry's rows (via the
   * `currencies` table — see `resolveListingCurrency`). When the
   * currency was never recorded this is 'USD' ONLY as the
   * documented assumed default; `currencyAssumed` says so, and
   * `currencyCode` must never be rendered as a recorded currency
   * in that case.
   */
  currencyCode: string;
  /** True when `currency_id` was NULL/unresolvable (USD assumed, not recorded). */
  currencyAssumed: boolean;
  /** True when the row carried a `currency_id` no `currencies` row explains. */
  unknownCurrencyId: boolean;
  /** Original recorded price, in `currencyCode`. Never FX-converted. */
  price: number;
  /** Merchant of the cheapest in-stock listing in this currency. */
  merchantId: string;
  /** Distinct merchants with this product in stock IN THIS currency. */
  merchantCount: number;
  /** This row's recorded compare-at price (same currency), or null. */
  compareAtPrice?: number | null;
  /** discountPercent(price, compareAtPrice) — same currency only; null when no real saving. */
  discountPercent?: number | null;
  /**
   * Section 17, Stage C item 14 (migration 045, unapplied): the
   * cheapest listing's verification. Defaults to unverified /
   * manual-intake when the columns are not there yet.
   */
  priceVerificationStatus?: PriceVerificationStatus;
  priceSource?: PriceSource;
  priceVerifiedAt?: string | null;
  /**
   * FX-ESTIMATED USD comparison (Task 3, server-side). An
   * estimate only: render with "≈" plus `fxSource` and
   * `fxFetchedAt`, never as the retailer's price, never stored.
   * Null when suppressed — see `fxSuppressedReason`. For a
   * recorded USD entry this is exactly `price` (identity, no FX
   * rate consumed); for an assumed-USD entry it is also `price`,
   * but `fxApproximate` is true because the currency itself is
   * assumed.
   */
  estimatedUsd: number | null;
  /**
   * Where the rate came from when an FX rate was used:
   * 'live' (er-api.com daily feed) or 'static' (approximate
   * fallback from services/currency.ts). Null for a USD-identity
   * estimate (no rate consumed) and for a suppressed estimate.
   * A 'static' estimate must always carry the "≈" + static-rate
   * caveat and must NEVER decide a "cheapest" badge on its own.
   */
  fxSource: FxSource | null;
  /** Feed update timestamp (live only); null for static / USD identity / suppressed. */
  fxFetchedAt: string | null;
  /**
   * True whenever `estimatedUsd` is approximate: always for a
   * non-USD conversion, and for a USD entry whose currency is
   * assumed. False only for a recorded-USD identity estimate.
   */
  fxApproximate: boolean;
  /** Present only when `estimatedUsd` is null. */
  fxSuppressedReason?: FxEstimateSuppressedReason;
}

/**
 * Lowest in-stock merchant prices for a product, per currency.
 * A product with no in-stock listing is absent from the map
 * (never a guessed price).
 */
export interface LowestMerchantPrice {
  /**
   * One entry per currency that has an in-stock listing, each
   * carrying that currency's cheapest original price. Sorted by
   * `estimatedUsd` ascending (entries with an estimate first);
   * entries without an estimate come last, ordered by
   * `currencyCode`. The ordering is a display/sort convenience
   * ONLY — it is not a "cheapest overall" claim, and a
   * static-source estimate in it never decides a cheapest badge.
   */
  cheapestByCurrency: CheapestPriceInCurrency[];
  /**
   * Distinct merchants with the product in stock across ALL
   * currencies (a merchant listed in two currencies counts once
   * here, and once in each currency's per-entry `merchantCount`).
   */
  merchantCount: number;
}

/**
 * Task 3 stale bound: the FX feed (open.er-api.com) publishes
 * DAILY rates (24h cadence) and the server revalidates every 12h
 * (`REVALIDATE_SECONDS` in services/fx-rates.ts), so a live rate
 * older than 24h + 12h = 36h is stale and its estimate is
 * suppressed. The static fallback has no feed date (`fetchedAt`
 * null) so this bound does not apply to it — its caveat is the
 * 'static' source label itself, not an age.
 */
export const FX_ESTIMATE_STALE_AFTER_MS = 36 * 60 * 60 * 1000;

/** True when a LIVE rate set's feed date is missing, unparseable, or older than the stale bound. */
function isLiveFxStale(fetchedAt: string | null): boolean {
  if (!fetchedAt) return true;
  const at = Date.parse(fetchedAt);
  if (!Number.isFinite(at)) return true;
  return Date.now() - at > FX_ESTIMATE_STALE_AFTER_MS;
}

/**
 * Compute the FX-estimated USD comparison for one cheapest-per-
 * currency entry. Pure function (no I/O) so the suppression rules
 * are testable in isolation. Never throws, never guesses.
 */
function estimateUsdForEntry(args: {
  price: number;
  currencyCode: string;
  currencyAssumed: boolean;
  unknownCurrencyId: boolean;
  fx: FxRateSet | null;
}): Pick<
  CheapestPriceInCurrency,
  'estimatedUsd' | 'fxSource' | 'fxFetchedAt' | 'fxApproximate' | 'fxSuppressedReason'
> {
  const { price, currencyCode, currencyAssumed, unknownCurrencyId, fx } = args;
  // The true currency is unknown (recorded id, unresolvable):
  // no conversion may be derived from it — not even via the
  // assumed-USD fallback used for the displayed price.
  if (unknownCurrencyId) {
    return {
      estimatedUsd: null,
      fxSource: null,
      fxFetchedAt: null,
      fxApproximate: true,
      fxSuppressedReason: 'unknown-currency',
    };
  }
  // USD needs no FX rate: the estimate is the price itself.
  // Approximate only when the USD itself is assumed, not recorded.
  if (currencyCode === 'USD') {
    return {
      estimatedUsd: price,
      fxSource: null,
      fxFetchedAt: null,
      fxApproximate: currencyAssumed,
    };
  }
  if (!fx || typeof fx.rates !== 'object' || fx.rates === null) {
    return {
      estimatedUsd: null,
      fxSource: null,
      fxFetchedAt: null,
      fxApproximate: true,
      fxSuppressedReason: 'fx-unavailable',
    };
  }
  if (fx.source === 'live' && isLiveFxStale(fx.fetchedAt)) {
    return {
      estimatedUsd: null,
      fxSource: null,
      fxFetchedAt: null,
      fxApproximate: true,
      fxSuppressedReason: 'fx-stale',
    };
  }
  // Rates are units of currency per 1 USD, so usd = local / rate.
  const rate = fx.rates[currencyCode as CurrencyCode];
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
    return {
      estimatedUsd: null,
      fxSource: null,
      fxFetchedAt: null,
      fxApproximate: true,
      fxSuppressedReason: 'unsupported-currency',
    };
  }
  const estimated = price / rate;
  if (!Number.isFinite(estimated)) {
    return {
      estimatedUsd: null,
      fxSource: null,
      fxFetchedAt: null,
      fxApproximate: true,
      fxSuppressedReason: 'unsupported-currency',
    };
  }
  return {
    // Rounded to cents; the value stays an estimate regardless.
    estimatedUsd: Math.round(estimated * 100) / 100,
    fxSource: fx.source,
    fxFetchedAt: fx.fetchedAt,
    fxApproximate: true,
  };
}

export interface ProductListResult {
  products: Product[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

// ---------------------------------------------------------------------------
// Row → domain mappers
// ---------------------------------------------------------------------------

interface ProductRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  image_url: string | null;
  gtin: string | null;
  /**
   * Section 20, #6 (migration 055, unapplied): optional on the
   * row because a live table that predates the migration has no
   * such column — see the 42703 retry below (same pattern as
   * the 045 columns).
   */
  model_number?: string | null;
  confidence_score: number;
  data_freshness: string;
  created_at: string;
  updated_at: string;
  /**
   * Section 17, Stage C items 14–15 (migration 045, unapplied):
   * optional on the row because a live table that predates the
   * migration has no such column — see the 42703 retry below.
   */
  status?: string | null;
  price_verification_status?: string | null;
  price_verified_at?: string | null;
}

/**
 * Section 17, Stage C items 14–15 — the product select, with and
 * without the migration 045 columns. The public query path selects
 * the new columns AND filters status = 'published'; when the live
 * table predates 045, PostgREST answers 42703 (undefined_column)
 * and the caller retries with the legacy column list and no
 * status filter — pre-migration rows were already public, so
 * they read as published + unverified (the normalizers below).
 * Never a throw, never an empty catalog, over an unapplied
 * migration.
 *
 * Section 20, #6: `model_number` (migration 055, unapplied) rides
 * the same retry — the legacy list has no model_number either, so
 * a pre-055 table reads modelNumber as null (honest empty state).
 */
const PRODUCT_COLUMNS =
  'id, name, slug, description, brand, category, image_url, gtin, model_number, confidence_score, data_freshness, created_at, updated_at, status, price_verification_status, price_verified_at';
const PRODUCT_COLUMNS_LEGACY =
  'id, name, slug, description, brand, category, image_url, gtin, confidence_score, data_freshness, created_at, updated_at';

/** PostgREST/Postgres code for "column does not exist". */
function isUndefinedColumnError(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '42703';
}

function mapProduct(row: ProductRow): Product {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    brand: row.brand,
    category: row.category,
    imageUrl: row.image_url,
    gtin: row.gtin,
    // Section 20, #6: null when the column is absent (055
    // unapplied) or the product has no recorded model number.
    modelNumber: row.model_number ?? null,
    // Final 100% — F-P2-03: the legacy `confidence_score` is NOT
    // emitted in API payloads any more. It is a field-presence
    // count (name +15, GTIN +20, …), floored at 50 by the DB
    // default, and it was quoted as "Data completeness 50%" —
    // never a completion or quality score. The honest number is
    // the 7-dimension data-quality score (services/
    // product-quality-score.ts). The column still exists (the
    // pipeline gate reads it internally); the public Product
    // shape keeps the field optional for older readers.
    dataFreshness: row.data_freshness,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status: normalizeProductStatus(row.status),
    priceVerificationStatus: normalizePriceVerificationStatus(
      row.price_verification_status
    ),
    priceVerifiedAt: row.price_verified_at ?? null,
  };
}

interface ProductImageRow {
  id: string;
  product_id: string;
  url: string;
  alt_text: string | null;
  is_primary: boolean;
  sort_order: number;
}

function mapProductImage(row: ProductImageRow): ProductImage {
  return {
    id: row.id,
    productId: row.product_id,
    url: row.url,
    altText: row.alt_text,
    isPrimary: row.is_primary,
    sortOrder: row.sort_order,
  };
}

interface ProductVariantRow {
  id: string;
  product_id: string;
  name: string;
  sku: string | null;
  attributes: Record<string, unknown>;
  image_url: string | null;
  in_stock: boolean;
  sort_order: number;
  active: boolean;
}

function mapProductVariant(row: ProductVariantRow): ProductVariant {
  return {
    id: row.id,
    productId: row.product_id,
    name: row.name,
    sku: row.sku,
    attributes: row.attributes,
    imageUrl: row.image_url,
    inStock: row.in_stock,
    sortOrder: row.sort_order,
    active: row.active,
  };
}

interface ProductAttributeRow {
  id: string;
  product_id: string;
  key: string;
  value: string;
  unit: string | null;
  group: string | null;
  sort_order: number;
  /** Migration 058 attribution (null when 058 is unapplied). */
  source?: string | null;
  verified_at?: string | null;
  verified_by?: string | null;
}

function mapProductAttribute(row: ProductAttributeRow): ProductAttribute {
  return {
    id: row.id,
    productId: row.product_id,
    key: row.key,
    value: row.value,
    unit: row.unit,
    group: row.group,
    sortOrder: row.sort_order,
    ...(row.source !== undefined ? { source: row.source } : {}),
    ...(row.verified_at !== undefined ? { verifiedAt: row.verified_at } : {}),
    ...(row.verified_by !== undefined ? { verifiedBy: row.verified_by } : {}),
  };
}

interface TagRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
}

function mapTag(row: TagRow): Tag {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
  };
}

/**
 * Lowest in-stock merchant price per product, PER CURRENCY
 * (H-06 Task 1 + Task 3), batched over one `merchant_products`
 * query plus one `currencies` lookup and one `getFxRates()` call.
 *
 * RULE (owner-approved): the cheapest retailer is shown separately
 * for each original currency — rows are grouped by their resolved
 * currency and the minimum ORIGINAL price is taken within each
 * group. Prices are NEVER sorted or compared across currencies:
 * the query orders by product then price only so the in-memory
 * per-currency minimum is deterministic, and the first row per
 * product is no longer "the cheapest" anything.
 *
 * Currency resolution: each row's `currency_id` resolves through
 * the `currencies` table via `resolveListingCurrency` (same
 * convention as services/refresh-currency.ts and
 * services/merchant-currency.ts). NULL `currency_id` resolves to
 * code 'USD' with `currencyAssumed: true` — never a silent USD.
 * A `currency_id` no `currencies` row explains resolves the same
 * way for the displayed price but is flagged
 * `unknownCurrencyId: true` and gets NO FX estimate.
 *
 * FX estimate (Task 3): `getFxRates()` is called ONCE per call
 * (er-api.com live daily + static fallback; server revalidates
 * every 12h). Each per-currency entry carries its own
 * `estimatedUsd` (computed at read time, never stored, never a
 * retailer price) with `fxSource` / `fxFetchedAt` /
 * `fxApproximate`. The estimate is SUPPRESSED (null +
 * `fxSuppressedReason`) when FX data is unavailable, when a live
 * rate is older than `FX_ESTIMATE_STALE_AFTER_MS` (36h), when the
 * rate is missing/invalid/non-finite, or when the currency is
 * unknown/unsupported. A static-source estimate is always marked
 * "≈" + static and must never decide a "cheapest" badge.
 *
 * Safety (unchanged): only in-stock, non-soft-deleted rows count.
 * Fail-soft throughout — a failed query, currencies lookup, or FX
 * fetch logs and returns empty/partial results, never a guessed
 * price. Tiered 42703 retry: full columns (045 verification +
 * currency_id) → without the 045 columns → legacy (neither);
 * a table predating `currency_id` reads every row as
 * currency-unrecorded (assumed USD), never as stored USD.
 */
export async function getLowestMerchantPrices(
  supabase: AnySupabaseClient,
  productIds: string[]
): Promise<Map<string, LowestMerchantPrice>> {
  const prices = new Map<string, LowestMerchantPrice>();
  const ids = Array.from(new Set(productIds.filter(Boolean)));
  if (ids.length === 0) return prices;
  try {
    // Currency codes by id, from the `currencies` table (seeded
    // in migration 003). Fail-soft: an unreadable table leaves
    // the map empty, so every non-NULL currency_id reads as
    // unknown (assumed USD + unknownCurrencyId), never as a
    // guessed code.
    const codeById = new Map<string, string>();
    try {
      const { data: currencyRows, error: currencyError } = (await supabase
        .from('currencies')
        .select('id, code')
        .limit(200)) as unknown as {
        data: Array<{ id: string; code: string }> | null;
        error: { code?: string; message: string } | null;
      };
      if (currencyError || !currencyRows) {
        if (currencyError) {
          logger.warn('getLowestMerchantPrices: currencies lookup failed', {
            error: currencyError.message,
          });
        }
      } else {
        for (const row of currencyRows) {
          const code = row.code?.trim().toUpperCase();
          if (code && /^[A-Z]{3}$/.test(code)) codeById.set(row.id, code);
        }
      }
    } catch (err) {
      logger.warn('getLowestMerchantPrices: currencies lookup failed', {
        error: String(err),
      });
    }

    // FX rates once per call (never per row). getFxRates() itself
    // never throws — it falls back to static rates — but guard
    // anyway: a null set suppresses every estimate, it never
    // invents one.
    let fx: FxRateSet | null = null;
    try {
      fx = await getFxRates();
    } catch (err) {
      logger.warn('getLowestMerchantPrices: FX rates unavailable', {
        error: String(err),
      });
      fx = null;
    }

    // Section 17, Stage C item 14: read the cheapest rows'
    // verification with the price, plus currency_id (migration
    // 005). Tiered 42703 retry: a table predating 045 loses the
    // verification columns; a table predating currency_id loses
    // that too — each tier retries instead of failing the whole
    // price lookup.
    const fetchRows = async (withVerification: boolean, withCurrency: boolean) => {
      // Plain string, not a literal union — the supabase-js
      // .select() generic cannot parse a union of two lists. The
      // awaited result is cast at this boundary (see getProducts).
      const columns: string = [
        'product_id',
        'merchant_id',
        'price',
        'compare_at_price',
        ...(withCurrency ? ['currency_id'] : []),
        ...(withVerification
          ? ['price_verification_status', 'price_source', 'price_verified_at']
          : []),
      ].join(', ');
      const result = await supabase
        .from('merchant_products')
        .select(columns)
        .in('product_id', ids)
        .is('deleted_at', null)
        .eq('in_stock', true)
        // Ordered by product then price so the per-currency
        // minimum below is deterministic. This ordering is NOT a
        // cross-currency ranking: the minimum is taken within
        // each currency group in memory.
        .order('product_id', { ascending: true })
        .order('price', { ascending: true });
      return result as unknown as {
        data: Array<{
          product_id: string;
          merchant_id: string;
          price: number | string;
          compare_at_price?: number | string | null;
          currency_id?: string | null;
          price_verification_status?: string | null;
          price_source?: string | null;
          price_verified_at?: string | null;
        }> | null;
        error: { code?: string; message: string } | null;
      };
    };
    let { data, error } = await fetchRows(true, true);
    let currencyColumnMissing = false;
    if (error && isUndefinedColumnError(error)) {
      ({ data, error } = await fetchRows(false, true));
    }
    if (error && isUndefinedColumnError(error)) {
      currencyColumnMissing = true;
      ({ data, error } = await fetchRows(false, false));
    }
    if (error || !data) {
      if (error) logger.warn('getLowestMerchantPrices: query failed', { error: error.message });
      return prices;
    }

    // Group rows per product per resolved currency. A row whose
    // currency_id column is missing (tier 3) is currency-
    // unrecorded by construction.
    interface CheapestRow {
      price: number;
      merchantId: string;
      compareAtPrice: number | null;
      priceVerificationStatus?: string | null;
      priceSource?: string | null;
      priceVerifiedAt?: string | null;
    }
    const cheapestByProductCurrency = new Map<
      string,
      Map<string, { resolved: { code: string; assumedUsd: boolean; unknownCurrencyId: boolean }; row: CheapestRow }>
    >();
    const merchantsByProductCurrency = new Map<string, Map<string, Set<string>>>();
    const merchantsByProduct = new Map<string, Set<string>>();
    for (const row of data ?? []) {
      const price = parseFloat(String(row.price));
      if (!Number.isFinite(price)) continue;
      const resolved = currencyColumnMissing
        ? { code: 'USD', assumedUsd: true, unknownCurrencyId: false }
        : resolveListingCurrency(row.currency_id ?? null, codeById);
      // Group key is the resolved code. Assumed-USD rows group
      // under 'USD' with currencyAssumed: true — the flag, not
      // the key, carries the assumption.
      const key = resolved.code;
      let byCurrency = cheapestByProductCurrency.get(row.product_id);
      if (!byCurrency) {
        byCurrency = new Map();
        cheapestByProductCurrency.set(row.product_id, byCurrency);
      }
      // Rows arrive price-ascending within the product, so the
      // first row per currency is that currency's cheapest;
      // later rows in the same currency can only tie or lose.
      // (A tie keeps the first row — deterministic by query order.)
      if (!byCurrency.has(key)) {
        const compareAt =
          row.compare_at_price === null || row.compare_at_price === undefined
            ? null
            : parseFloat(String(row.compare_at_price));
        byCurrency.set(key, {
          resolved,
          row: {
            price,
            merchantId: row.merchant_id,
            compareAtPrice: Number.isFinite(compareAt as number) ? (compareAt as number) : null,
            priceVerificationStatus: row.price_verification_status,
            priceSource: row.price_source,
            priceVerifiedAt: row.price_verified_at,
          },
        });
      }
      let merchantsInCurrency = merchantsByProductCurrency.get(row.product_id);
      if (!merchantsInCurrency) {
        merchantsInCurrency = new Map();
        merchantsByProductCurrency.set(row.product_id, merchantsInCurrency);
      }
      let merchants = merchantsInCurrency.get(key);
      if (!merchants) {
        merchants = new Set<string>();
        merchantsInCurrency.set(key, merchants);
      }
      if (row.merchant_id) merchants.add(row.merchant_id);
      let allMerchants = merchantsByProduct.get(row.product_id);
      if (!allMerchants) {
        allMerchants = new Set<string>();
        merchantsByProduct.set(row.product_id, allMerchants);
      }
      if (row.merchant_id) allMerchants.add(row.merchant_id);
    }

    for (const [productId, byCurrency] of cheapestByProductCurrency) {
      const entries: CheapestPriceInCurrency[] = [];
      for (const [currencyCode, { resolved, row }] of byCurrency) {
        const merchantCount =
          merchantsByProductCurrency.get(productId)?.get(currencyCode)?.size ?? 0;
        // Section 16, #30 — compare-at / discount come from this
        // currency's cheapest row only, so the discount is always
        // within one currency, never across currencies.
        const estimate = estimateUsdForEntry({
          price: row.price,
          currencyCode,
          currencyAssumed: resolved.assumedUsd,
          unknownCurrencyId: resolved.unknownCurrencyId,
          fx,
        });
        entries.push({
          currencyCode,
          currencyAssumed: resolved.assumedUsd,
          unknownCurrencyId: resolved.unknownCurrencyId,
          price: row.price,
          merchantId: row.merchantId,
          merchantCount,
          compareAtPrice: row.compareAtPrice,
          discountPercent: discountPercent(row.price, row.compareAtPrice),
          priceVerificationStatus: normalizePriceVerificationStatus(
            row.priceVerificationStatus
          ),
          // Phase 4 (Audit 2, item 5): an unknown source reads as
          // unknown, never as a fabricated 'manual-intake'.
          priceSource: normalizePriceSource(row.priceSource),
          priceVerifiedAt: row.priceVerifiedAt ?? null,
          ...estimate,
        });
      }
      // Display/sort convenience only (see LowestMerchantPrice):
      // estimated USD ascending, estimates first; no-estimate
      // entries last, ordered by currency code.
      entries.sort((a, b) => {
        if (a.estimatedUsd === null && b.estimatedUsd === null) {
          return a.currencyCode.localeCompare(b.currencyCode);
        }
        if (a.estimatedUsd === null) return 1;
        if (b.estimatedUsd === null) return -1;
        return a.estimatedUsd - b.estimatedUsd;
      });
      prices.set(productId, {
        cheapestByCurrency: entries,
        merchantCount: merchantsByProduct.get(productId)?.size ?? 0,
      });
    }
  } catch (err) {
    logger.error('getLowestMerchantPrices: unexpected error', { error: String(err) });
  }
  return prices;
}

// ---------------------------------------------------------------------------
// Product list (paginated, filterable)
// ---------------------------------------------------------------------------

/**
 * Fetch a paginated, filterable list of products.
 *
 * Supports search (ilike on name), category filter, and brand filter.
 * Only non-soft-deleted products are returned.
 *
 * Sorting: 'newest' (default) and 'name' order in SQL, so pagination
 * stays exact. 'price' sorts by the lowest FX-estimated USD
 * comparison (H-06: approximate, "≈" — raw prices in different
 * currencies are never compared), which lives in
 * `merchant_products`, not `products` — so the filtered set is
 * fetched first (at most 100 rows; the catalog is 10 products),
 * sorted in memory, then paged. Products with no FX estimate sort
 * last in both directions: they have no comparable price to rank by.
 */
export async function getProducts(
  supabase: AnySupabaseClient,
  options: ProductListOptions = {}
): Promise<ProductListResult> {
  const page = Math.max(1, options.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, options.pageSize ?? 20));
  const offset = (page - 1) * pageSize;
  const sort = options.sort ?? 'newest';
  const order = options.order ?? (sort === 'newest' ? 'desc' : 'asc');

  try {
    // Section 17, Stage C item 15: public surfaces list published
    // products only — a pending intake row can never render here,
    // in /api/v1/products, or on /brands/* + /categories/* (all
    // read through this function). Built as a factory so a 42703
    // (migration 045 unapplied) retries once without the new
    // columns and without the status filter — pre-migration rows
    // were already public.
    const runListQuery = async (withNewColumns: boolean) => {
      // Columns as a plain string (not a literal union): the
      // supabase-js .select() generic cannot parse a union of two
      // column lists, and this query needs both shapes. The
      // awaited result is therefore cast at this boundary — the
      // columns are exactly PRODUCT_COLUMNS / _LEGACY above.
      const columns: string = withNewColumns ? PRODUCT_COLUMNS : PRODUCT_COLUMNS_LEGACY;
      let query = supabase
        .from('products')
        .select(columns, {
          count: 'exact',
        })
        .is('deleted_at', null)
        // Exclude the database health-check row ('sample-laptop'). Every
        // other caller already excludes it (recommendations, bundles,
        // gifts, sustainability); this was the one leak, surfacing it
        // in the public products API and the /brands/* + /categories/*
        // pages. Excluding in the query (not post-filtering) keeps the
        // exact count / pagination honest. The row itself stays in the
        // live database for health checks — it is never deleted here.
        .neq('slug', EXCLUDED_SLUGS[0])
        .order(sort === 'name' ? 'name' : 'created_at', { ascending: order === 'asc' });

      if (withNewColumns) {
        query = query.eq('status', PUBLISHED_PRODUCT_STATUS);
      }

      if (options.search) {
        // Search name, description, brand and category — not just name — so
        // a term like "laptop" finds the laptop products instead of nothing.
        // Phase 4 (security, L4): escapeLike, not strip — a literal
        // `%`, `_` or `\` in the term must stay literal, never become
        // a LIKE wildcard (a `\` used to escape the following `%`).
        const term = escapeLike(options.search);
        query = query.or(
          `name.ilike.%${term}%,description.ilike.%${term}%,brand.ilike.%${term}%,category.ilike.%${term}%`
        );
      }
      if (options.category) {
        query = query.eq('category', options.category);
      }
      if (options.brand) {
        query = query.eq('brand', options.brand);
      }

      // Price sort needs the merchant prices first: fetch the whole
      // filtered set (capped at 100 rows, the pageSize max) unsliced,
      // sort in memory, then slice the requested page below.
      if (sort === 'price') {
        query = query.range(0, 99);
      } else {
        query = query.range(offset, offset + pageSize - 1);
      }
      return (await query) as unknown as {
        data: ProductRow[] | null;
        error: { code?: string; message: string } | null;
        count: number | null;
      };
    };

    let { data, error, count } = await runListQuery(true);
    if (error && isUndefinedColumnError(error)) {
      ({ data, error, count } = await runListQuery(false));
    }

    if (error) {
      logger.warn('getProducts: query failed', { error: error.message });
      return { products: [], total: 0, page, pageSize, totalPages: 0 };
    }

    let products = (data ?? []).map(mapProduct);
    const total = count ?? 0;
    const totalPages = Math.ceil(total / pageSize);

    // FINAL 100% (F-P1-29) — the brief's 5-state price machine on
    // every listed product that actually shows a price. The
    // verification stamp comes from the first per-currency
    // cheapest entry (lowest FX estimate first — see
    // getLowestMerchantPrices), not from any cross-currency
    // "cheapest": a product with no in-stock listing shows no
    // price and carries no priceState (absent = unknown, never
    // guessed). For the price sort the lookup below already ran;
    // otherwise one bounded lookup for the page's ids.
    let lowest: Map<string, LowestMerchantPrice> | null = null;
    if (sort === 'price') {
      lowest = await getLowestMerchantPrices(
        supabase,
        products.map((p) => p.id)
      );
      // H-06: cross-currency price sort uses ONLY the FX-estimated
      // USD comparison (approximate, "≈") — raw prices in different
      // currencies are never compared. No estimate → sorts last.
      const lowestEstimatedUsd = (id: string): number | null => {
        const entries = lowest?.get(id)?.cheapestByCurrency ?? [];
        let min: number | null = null;
        for (const e of entries) {
          if (e.estimatedUsd !== null && Number.isFinite(e.estimatedUsd)) {
            min = min === null ? e.estimatedUsd : Math.min(min, e.estimatedUsd);
          }
        }
        return min;
      };
      products = [...products].sort((a, b) => {
        const pa = lowestEstimatedUsd(a.id);
        const pb = lowestEstimatedUsd(b.id);
        if (pa === null && pb === null) return 0;
        if (pa === null) return 1;
        if (pb === null) return -1;
        return order === 'asc' ? pa - pb : pb - pa;
      });
      products = products.slice(offset, offset + pageSize);
    }
    if (lowest === null) {
      lowest = await getLowestMerchantPrices(
        supabase,
        products.map((p) => p.id)
      );
    }
    const lowestById = lowest;
    products = products.map((p) => {
      const cheapest = lowestById.get(p.id)?.cheapestByCurrency[0];
      if (!cheapest) return p;
      return {
        ...p,
        priceState: derivePriceState({
          priceVerificationStatus:
            cheapest.priceVerificationStatus ??
            p.priceVerificationStatus ??
            'unverified',
          priceVerifiedAt: cheapest.priceVerifiedAt ?? p.priceVerifiedAt ?? null,
          // The last check of the price shown: the listing's own
          // check date when known, else the product row's
          // freshness stamp.
          lastCheckedAt: p.dataFreshness ?? null,
          hasRecordedPrice: true,
          hasLiveSource: null,
        }),
      };
    });

    return { products, total, page, pageSize, totalPages };
  } catch (err) {
    logger.error('getProducts: unexpected error', { error: String(err) });
    return { products: [], total: 0, page, pageSize, totalPages: 0 };
  }
}

// ---------------------------------------------------------------------------
// Single product lookups
// ---------------------------------------------------------------------------

/**
 * Fetch a single product by ID.
 * Returns `null` if not found or on error.
 */
export async function getProductById(
  supabase: AnySupabaseClient,
  id: string
): Promise<Product | null> {
  try {
    // Section 17, Stage C item 15: a pending product is not a
    // public product — same 42703 retry as getProducts. The
    // awaited result is cast at this boundary (see getProducts).
    const runSingleQuery = async (withNewColumns: boolean) => {
      // Plain string, not a literal union — see getProducts.
      const columns: string = withNewColumns ? PRODUCT_COLUMNS : PRODUCT_COLUMNS_LEGACY;
      let query = supabase
        .from('products')
        .select(columns)
        .eq('id', id)
        .neq('slug', EXCLUDED_SLUGS[0])
        .is('deleted_at', null);
      if (withNewColumns) query = query.eq('status', PUBLISHED_PRODUCT_STATUS);
      return (await query.maybeSingle()) as unknown as {
        data: ProductRow | null;
        error: { code?: string; message: string } | null;
      };
    };
    let { data, error } = await runSingleQuery(true);
    if (error && isUndefinedColumnError(error)) {
      ({ data, error } = await runSingleQuery(false));
    }

    if (error || !data) {
      if (error) logger.warn('getProductById: query failed', { error: error.message });
      return null;
    }

    return mapProduct(data);
  } catch (err) {
    logger.error('getProductById: unexpected error', { error: String(err) });
    return null;
  }
}

/**
 * Fetch a single product by slug.
 * Returns `null` if not found or on error.
 *
 * The 'sample-laptop' health-check row is excluded here, so it can
 * never render as a public product page, SEO record, OG image, or
 * [slug] sub-resource (merchants, prices, deals, QA, reviews) — all
 * of those resolve through this function or getCachedProductBySlug.
 * The row itself stays in the live database for health checks.
 */
export async function getProductBySlug(
  supabase: AnySupabaseClient,
  slug: string
): Promise<Product | null> {
  try {
    // Section 17, Stage C item 15: a pending product is not a
    // public product — same 42703 retry as getProducts. The
    // awaited result is cast at this boundary (see getProducts).
    const runSingleQuery = async (withNewColumns: boolean) => {
      // Plain string, not a literal union — see getProducts.
      const columns: string = withNewColumns ? PRODUCT_COLUMNS : PRODUCT_COLUMNS_LEGACY;
      let query = supabase
        .from('products')
        .select(columns)
        .eq('slug', slug)
        .neq('slug', EXCLUDED_SLUGS[0])
        .is('deleted_at', null);
      if (withNewColumns) query = query.eq('status', PUBLISHED_PRODUCT_STATUS);
      return (await query.maybeSingle()) as unknown as {
        data: ProductRow | null;
        error: { code?: string; message: string } | null;
      };
    };
    let { data, error } = await runSingleQuery(true);
    if (error && isUndefinedColumnError(error)) {
      ({ data, error } = await runSingleQuery(false));
    }

    if (error || !data) {
      if (error) logger.warn('getProductBySlug: query failed', { error: error.message });
      return null;
    }

    return mapProduct(data);
  } catch (err) {
    logger.error('getProductBySlug: unexpected error', { error: String(err) });
    return null;
  }
}

/**
 * Fetch a product by slug with Stale-While-Revalidate caching.
 * Uses `swrGet` from `@/lib/cache` with `cacheKey('product', slug)`.
 */
export async function getCachedProductBySlug(
  supabase: AnySupabaseClient,
  slug: string
): Promise<Product | null> {
  const key = cacheKey('product', slug);
  return swrGet<Product | null>(
    key,
    () => getProductBySlug(supabase, slug),
    60_000, // 1 min fresh
    300_000 // 5 min stale
  );
}

// ---------------------------------------------------------------------------
// Product relations
// ---------------------------------------------------------------------------

/**
 * Fetch images for a product.
 * Returns an array of `{ id, url, altText, isPrimary }` ordered by sort order.
 *
 * FINAL 100%, F-P1-40 — the read also carries the per-image
 * verification verdict (`verificationStatus` / `checkedAt`,
 * migration 069) when the columns exist; when 069 is unapplied
 * the select retries without them and the verdicts read as null
 * (unknown), never as "verified". The legacy shape is unchanged.
 */
export async function getProductImages(
  supabase: AnySupabaseClient,
  productId: string
): Promise<
  {
    id: string;
    url: string;
    altText: string | null;
    isPrimary: boolean;
    verificationStatus?: import('@/services/pipeline/image-processing').ImageVerificationStatus | null;
    checkedAt?: string | null;
  }[]
> {
  try {
    const runQuery = async (withVerification: boolean) => {
      const columns = withVerification
        ? 'id, url, alt_text, is_primary, verification_status, checked_at'
        : 'id, url, alt_text, is_primary';
      return (await supabase
        .from('product_images')
        .select(columns)
        .eq('product_id', productId)
        .order('sort_order', { ascending: true })) as unknown as {
        data: Record<string, unknown>[] | null;
        error: { code?: string; message: string } | null;
      };
    };
    let { data, error } = await runQuery(true);
    let verificationMissing = false;
    if (error && (error as { code?: string }).code === '42703') {
      verificationMissing = true;
      ({ data, error } = await runQuery(false));
    }
    if (error || !data) {
      if (error) logger.warn('getProductImages: query failed', { error: error.message });
      return [];
    }

    return data.map((row) => ({
      id: row.id as string,
      url: row.url as string,
      altText: row.alt_text as string | null,
      isPrimary: row.is_primary as boolean,
      ...(verificationMissing
        ? { verificationStatus: null, checkedAt: null }
        : {
            verificationStatus:
              (row.verification_status as
                | import('@/services/pipeline/image-processing').ImageVerificationStatus
                | null) ?? null,
            checkedAt: (row.checked_at as string | null) ?? null,
          }),
    }));
  } catch (err) {
    logger.error('getProductImages: unexpected error', { error: String(err) });
    return [];
  }
}

/**
 * Fetch active (non-deleted) product variants.
 */
export async function getProductVariants(
  supabase: AnySupabaseClient,
  productId: string
): Promise<ProductVariant[]> {
  try {
    const { data, error } = await supabase
      .from('product_variants')
      .select('id, product_id, name, sku, attributes, image_url, in_stock, sort_order, active')
      .eq('product_id', productId)
      .eq('active', true)
      .is('deleted_at', null)
      .order('sort_order', { ascending: true });

    if (error || !data) {
      if (error) logger.warn('getProductVariants: query failed', { error: error.message });
      return [];
    }

    return data.map((row) => mapProductVariant(row as ProductVariantRow));
  } catch (err) {
    logger.error('getProductVariants: unexpected error', { error: String(err) });
    return [];
  }
}

/**
 * Fetch structured product attributes (EAV-style specs).
 *
 * FINAL 100%, F-P2-31 — the read carries per-spec attribution
 * (`source` / `verified_at` / `verified_by`, migration 058) when
 * the columns exist; when 058 is unapplied it retries with the
 * 004 columns and the attribution reads as undefined ("source
 * not recorded"), never as a guessed source.
 */
export async function getProductAttributes(
  supabase: AnySupabaseClient,
  productId: string
): Promise<ProductAttribute[]> {
  try {
    const runQuery = async (withAttribution: boolean) => {
      const columns = withAttribution
        ? 'id, product_id, key, value, unit, group, sort_order, source, verified_at, verified_by'
        : 'id, product_id, key, value, unit, group, sort_order';
      return (await supabase
        .from('product_attributes')
        .select(columns)
        .eq('product_id', productId)
        .order('sort_order', { ascending: true })) as unknown as {
        data: Record<string, unknown>[] | null;
        error: { code?: string; message: string } | null;
      };
    };
    let { data, error } = await runQuery(true);
    if (error && (error as { code?: string }).code === '42703') {
      ({ data, error } = await runQuery(false));
    }
    if (error || !data) {
      if (error) logger.warn('getProductAttributes: query failed', { error: error.message });
      return [];
    }

    return data.map((row) => mapProductAttribute(row as unknown as ProductAttributeRow));
  } catch (err) {
    logger.error('getProductAttributes: unexpected error', { error: String(err) });
    return [];
  }
}

/**
 * Fetch tags associated with a product via the `product_tags` join table.
 */
export async function getProductTags(
  supabase: AnySupabaseClient,
  productId: string
): Promise<Tag[]> {
  try {
    const { data, error } = await supabase
      .from('product_tags')
      .select(
        'tags(id, name, slug, description)'
      )
      .eq('product_id', productId);

    if (error || !data) {
      if (error) logger.warn('getProductTags: query failed', { error: error.message });
      return [];
    }

    const tags: Tag[] = [];
    for (const row of data) {
      const tagRow = (row as { tags: TagRow | TagRow[] | null }).tags;
      if (Array.isArray(tagRow)) {
        for (const t of tagRow) tags.push(mapTag(t));
      } else if (tagRow) {
        tags.push(mapTag(tagRow));
      }
    }
    return tags;
  } catch (err) {
    logger.error('getProductTags: unexpected error', { error: String(err) });
    return [];
  }
}

// ---------------------------------------------------------------------------
// Facets: categories & brands (derived from the products table)
// ---------------------------------------------------------------------------

/**
 * Return distinct top-level category names from the `products` table.
 * These are the legacy text-based `category` column values (not the
 * `categories` reference table — see `services/catalog.ts` for that).
 */
export async function getCategories(
  supabase: AnySupabaseClient
): Promise<string[]> {
  try {
    // Section 17, Stage C item 15: a pending product's category
    // must not appear in the public facet list either (same 42703
    // retry as getProducts — the facet is derived from products).
    const buildQuery = (withStatus: boolean) => {
      let query = supabase
        .from('products')
        .select('slug, category')
        .not('category', 'is', null)
        .neq('slug', EXCLUDED_SLUGS[0])
        .is('deleted_at', null);
      if (withStatus) query = query.eq('status', PUBLISHED_PRODUCT_STATUS);
      return query;
    };
    let { data, error } = await buildQuery(true);
    if (error && isUndefinedColumnError(error)) {
      ({ data, error } = await buildQuery(false));
    }

    if (error || !data) {
      if (error) logger.warn('getCategories: query failed', { error: error.message });
      return [];
    }

    const categories = new Set<string>();
    for (const row of data) {
      if (row.category) categories.add(row.category);
    }
    return Array.from(categories).sort();
  } catch (err) {
    logger.error('getCategories: unexpected error', { error: String(err) });
    return [];
  }
}

/**
 * Return distinct brand names from the `products` table.
 * These are the legacy text-based `brand` column values (not the
 * `brands` reference table — see `services/catalog.ts` for that).
 */
export async function getBrands(
  supabase: AnySupabaseClient
): Promise<string[]> {
  try {
    // Section 17, Stage C item 15: same published-only facet
    // rule as getCategories (42703 retry while 045 is unapplied).
    const buildQuery = (withStatus: boolean) => {
      let query = supabase
        .from('products')
        .select('slug, brand')
        .not('brand', 'is', null)
        .neq('slug', EXCLUDED_SLUGS[0])
        .is('deleted_at', null);
      if (withStatus) query = query.eq('status', PUBLISHED_PRODUCT_STATUS);
      return query;
    };
    let { data, error } = await buildQuery(true);
    if (error && isUndefinedColumnError(error)) {
      ({ data, error } = await buildQuery(false));
    }

    if (error || !data) {
      if (error) logger.warn('getBrands: query failed', { error: error.message });
      return [];
    }

    const brands = new Set<string>();
    for (const row of data) {
      if (row.brand) brands.add(row.brand);
    }
    return Array.from(brands).sort();
  } catch (err) {
    logger.error('getBrands: unexpected error', { error: String(err) });
    return [];
  }
}

// ---------------------------------------------------------------------------
// View count
// ---------------------------------------------------------------------------

/**
 * Increment the `view_count` column for a product (popularity signal).
 * Failures are logged but do not throw.
 */
export async function incrementViewCount(
  supabase: AnySupabaseClient,
  productId: string
): Promise<void> {
  try {
    // Use an RPC-free increment via raw update — Supabase JS doesn't support
    // atomic increments directly, so we read-then-write. For high-traffic
    // scenarios this should be replaced with a Postgres RPC (e.g. `rpc('increment_view_count')`).
    const { data, error } = await supabase
      .from('products')
      .select('view_count')
      .eq('id', productId)
      .maybeSingle();

    if (error || !data) {
      if (error) logger.warn('incrementViewCount: read failed', { error: error.message });
      return;
    }

    const next = (data.view_count ?? 0) + 1;
    const { error: updateError } = await supabase
      .from('products')
      .update({ view_count: next })
      .eq('id', productId);

    if (updateError) {
      logger.warn('incrementViewCount: update failed', { error: updateError.message });
    }
  } catch (err) {
    logger.error('incrementViewCount: unexpected error', { error: String(err) });
  }
}

// Re-export Category type for convenience (used by catalog service consumers)
export type { Category };
