/**
 * Merchant-product referential integrity helpers (Phase 2, 2026-11-24).
 *
 * The live `merchant_products.product_id` foreign key is missing, so the
 * FK is not the guard it is in migration 005 — the application layer
 * has to check product existence before it writes a listing, fail
 * loudly when the product is gone, and leave an audit trail. These
 * helpers are the single implementation every writer shares, so the
 * check cannot drift per writer again.
 *
 * - `assertProductExists` — the product-existence lookup, mirroring
 *   the attach route's existing validation
 *   (`services/merchant-listing-match.ts`: SELECT products by id,
 *   error "Unknown product"). Fail-closed: a lookup error counts as
 *   "not exists", never as "assume it exists".
 * - `logRejectedOrphanListing` — the audit row for a rejected orphan
 *   attempt, via the existing `createAuditLog` mechanism
 *   (`services/audit-logs.ts`, table `audit_logs`, migration 001).
 *   No new audit mechanism is invented here. The helper never
 *   throws: audit loss is reported via the logger, and the caller
 *   still returns its loud rejection.
 * - `checkMerchantIntegrity` — the read-only orphan detector the
 *   defect never had (SELECT only, no writes of any kind). FK
 *   presence cannot be read through the PostgREST client
 *   (`pg_constraint` is not an exposed table), so the report
 *   carries `fkPresent: null` ("unknown") unless the caller
 *   supplies it from the companion SQL query
 *   (`MERCHANT_INTEGRITY_FK_CHECK_SQL`, run in the SQL Editor).
 *   An unknown FK is reported as unknown, never guessed.
 */

import type { AnySupabaseClient } from '@/lib/supabase/types';
import { logger } from '@/lib/config/logger';
import { createAuditLog } from '@/services/audit-logs';

/** Action recorded in `audit_logs` for every rejected orphan attempt. */
export const REJECTED_ORPHAN_AUDIT_ACTION = 'merchant_listing.rejected_orphan';

/**
 * SQL Editor query that decides FK presence live. The JS client
 * cannot run it (pg_constraint is not PostgREST-exposed), so the
 * CLI script prints it for the operator instead of guessing.
 */
export const MERCHANT_INTEGRITY_FK_CHECK_SQL =
  "SELECT conname, convalidated, pg_get_constraintdef(oid) AS definition " +
  "FROM pg_constraint WHERE conrelid = 'public.merchant_products'::regclass " +
  "AND conname = 'merchant_products_product_id_fkey';";

export interface ProductExistence {
  exists: boolean;
  /** Lookup error message, when the lookup itself failed. */
  error?: string;
}

/**
 * Does a live, not-soft-deleted `products` row exist for this
 * id? The query filters `deleted_at IS NULL`, so a soft-deleted
 * row counts as not-exists — a listing must never be written
 * for a product the admin soft-deleted (its listings were
 * soft-deleted with it). Array-form select, so it works against
 * the real client and every in-test fake. Fail-closed on lookup
 * error.
 */
export async function assertProductExists(
  supabase: AnySupabaseClient,
  productId: string
): Promise<ProductExistence> {
  try {
    const { data, error } = (await supabase
      .from('products')
      .select('id')
      .eq('id', productId)
      .is('deleted_at', null)) as unknown as {
      data: Array<{ id: string }> | null;
      error: { code?: string; message: string } | null;
    };
    if (error) {
      return { exists: false, error: error.message };
    }
    return { exists: (data ?? []).length > 0 };
  } catch (err) {
    return { exists: false, error: String(err) };
  }
}

export interface RejectedOrphanListingInput {
  productId: string;
  merchantId?: string | null;
  /** Writer that rejected the row ('merchant-feed', 'ebay-browse-api', 'manual-intake'). */
  source: string;
  reason: string;
}

/**
 * Audit a rejected orphan attempt via the existing `audit_logs`
 * mechanism. Never throws and never fails the caller's rejection:
 * `createAuditLog` itself logs an insert failure instead of
 * crashing the request, and this wrapper additionally swallows a
 * client-level throw (e.g. a test fake with no `audit_logs`
 * table) so the loud rejection still reaches the caller.
 */
export async function logRejectedOrphanListing(
  supabase: AnySupabaseClient,
  input: RejectedOrphanListingInput
): Promise<{ logged: boolean }> {
  try {
    await createAuditLog(supabase, null, {
      action: REJECTED_ORPHAN_AUDIT_ACTION,
      resource: 'merchant_products',
      resourceId: input.productId,
      metadata: {
        merchantId: input.merchantId ?? null,
        source: input.source,
        reason: input.reason,
      },
    });
    return { logged: true };
  } catch (err) {
    logger.warn('logRejectedOrphanListing: audit write failed', {
      error: String(err),
      productId: input.productId,
      source: input.source,
    });
    return { logged: false };
  }
}

export interface MerchantIntegrityReport {
  /** Live (not soft-deleted) `merchant_products` rows read (0 when the table is missing/empty). */
  totalListings: number;
  /** Rows whose `product_id` matches a live `products` row. */
  reachableListings: number;
  /** Rows whose `product_id` matches no live `products` row. */
  orphanCount: number;
  /** Distinct orphan `product_id`s, capped at 50 (a sample, not the full set). */
  orphanProductIds: string[];
  /**
   * Whether the `merchant_products.product_id` FK exists live.
   * `null` = unknown (the JS client cannot read pg_constraint;
   * run MERCHANT_INTEGRITY_FK_CHECK_SQL in the SQL Editor).
   */
  fkPresent: boolean | null;
  /** The companion SQL that decides `fkPresent`. */
  fkCheckSql: string;
  checkedAt: string;
}

const ORPHAN_ID_SAMPLE_LIMIT = 50;

/**
 * Read-only orphan detector (SELECT only). Reads every LIVE
 * listing's `product_id` and every LIVE product's `id` (both
 * filtered `deleted_at IS NULL`) and joins them in memory —
 * the PostgREST client has no LEFT JOIN — then reports how many
 * listings dangle. A listing pointing at a soft-deleted product
 * is an orphan; a soft-deleted listing is not counted at all
 * (it is already dead — the admin soft-deleted it with its
 * product). Throws only when a read itself fails, so a
 * scripted run fails loudly instead of reporting "0 orphans"
 * from an unreadable table.
 */
export async function checkMerchantIntegrity(
  supabase: AnySupabaseClient,
  opts: { fkPresent?: boolean | null; limit?: number } = {}
): Promise<MerchantIntegrityReport> {
  const limit = opts.limit ?? 5000;
  const { data: listingRows, error: listingError } = (await supabase
    .from('merchant_products')
    .select('product_id')
    .is('deleted_at', null)
    .limit(limit)) as unknown as {
    data: Array<{ product_id: string }> | null;
    error: { code?: string; message: string } | null;
  };
  if (listingError || !listingRows) {
    throw new Error(
      `merchant integrity check: could not read merchant_products: ${listingError?.message ?? 'no rows returned'}`
    );
  }
  const { data: productRows, error: productError } = (await supabase
    .from('products')
    .select('id')
    .is('deleted_at', null)
    .limit(limit)) as unknown as {
    data: Array<{ id: string }> | null;
    error: { code?: string; message: string } | null;
  };
  if (productError || !productRows) {
    throw new Error(
      `merchant integrity check: could not read products: ${productError?.message ?? 'no rows returned'}`
    );
  }
  const liveIds = new Set(productRows.map((p) => p.id));
  const orphanIds = new Set<string>();
  let reachable = 0;
  for (const row of listingRows) {
    if (liveIds.has(row.product_id)) {
      reachable += 1;
    } else {
      orphanIds.add(row.product_id);
    }
  }
  return {
    totalListings: listingRows.length,
    reachableListings: reachable,
    orphanCount: listingRows.length - reachable,
    orphanProductIds: [...orphanIds].slice(0, ORPHAN_ID_SAMPLE_LIMIT),
    fkPresent: opts.fkPresent ?? null,
    fkCheckSql: MERCHANT_INTEGRITY_FK_CHECK_SQL,
    checkedAt: new Date().toISOString(),
  };
}
