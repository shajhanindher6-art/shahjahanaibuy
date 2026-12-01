/**
 * Phase 3 (G2) — pipeline `merchant_products` writer.
 *
 * The pipeline refresh processor re-fetched prices and recorded
 * price-history points, but it never wrote the merchant listing
 * itself: `merchant_products` only ever gained rows from the eBay
 * refresh and the admin intake. So a pipeline-refreshed product
 * had a fresh history point and no listing row — and the
 * verification gate (which reads the latest listing) could never
 * pass for it. This writer closes that gap.
 *
 * One row per (merchant, product) — the table's UNIQUE
 * constraint — so a second write for the same pair UPDATES the
 * row instead of inserting a duplicate. Every write records its
 * provenance (source 'merchant-feed') with the 42703 retry:
 * while migration 045 is unapplied the row is written without
 * the stamp columns instead of failing the refresh.
 *
 * Phase 4 (security, H5) — the writer NEVER stamps a row
 * 'verified'. It writes 'unverified' with no verified_at: the
 * fetch is real, but verification is the gate's job, and only
 * the gate path (`markProductVerified`, services/price-
 * verification.ts) confers 'verified' — on the listing row as
 * well as the products rollup, after every required leg passes.
 * A writer-stamped row and a gate-refused rollup used to
 * disagree, and the public read path surfaces the ROW's status
 * (services/commerce.ts) — so a refused product displayed as
 * verified. The row is re-stamped only after the gate passes,
 * in the same refresh run that stamps the rollup.
 *
 * Fail-closed, in order — a skipped write writes nothing:
 *  - the upstream fetch failed (`fetchError`) → skipped;
 *  - the fetch time is missing/unparseable → skipped (a listing
 *    must never be stamped with a guessed time);
 *  - missing/invalid SKU, invalid URL, non-positive price,
 *    unknown currency → skipped with the reason;
 *  - a currency the `currencies` table does not know → skipped,
 *    never recorded as USD (the history point may count an
 *    assumed USD; the verified listing may not);
 *  - a DB error → skipped with the reason, never thrown.
 * The writer never calls a provider and never invents data.
 */

import { validateMerchantUrl } from '@/lib/verification/merchant-url';
import { validateMerchantSku } from '@/lib/verification/merchant-sku';
import { isCurrencyCode } from '@/lib/currency-converter';
import type { AnySupabaseClient } from '@/lib/supabase/types';
import { logger } from '@/lib/config/logger';
import {
  assertProductExists,
  logRejectedOrphanListing,
} from '@/services/merchant-integrity';

export interface PipelineMerchantListingInput {
  productId: string;
  retailerId: string;
  retailerSlug: string;
  /** Provider's external id for the product — the listing SKU. */
  sku: string | null;
  url: string | null;
  price: number | null;
  currency: string | null;
  availability: string | null;
  /** ISO time of the actual provider fetch. Required. */
  fetchedAt: string;
  /** Set when the upstream fetch failed — the writer writes nothing. */
  fetchError?: string | null;
}

export type MerchantListingWriteOutcome = 'inserted' | 'updated' | 'skipped' | 'rejected';

export interface MerchantListingWriteResult {
  outcome: MerchantListingWriteOutcome;
  reason?: string;
  merchantProductId?: string;
}

type DbError = { code?: string; message: string } | null;

function isUndefinedColumnError(error: DbError): boolean {
  return error?.code === '42703';
}

/**
 * Run a merchant-row write with the verification stamp, retrying
 * without the stamp columns on 42703 (migration 045 unapplied) —
 * the same pattern as `writeEbayMerchantRow` in ebay-refresh.
 */
async function writeWithStampRetry<T extends { error: DbError }>(
  run: (withStamp: boolean) => Promise<T>
): Promise<T> {
  const first = await run(true);
  if (first.error && isUndefinedColumnError(first.error)) {
    return run(false);
  }
  return first;
}

export async function writePipelineMerchantListing(
  supabase: AnySupabaseClient,
  input: PipelineMerchantListingInput
): Promise<MerchantListingWriteResult> {
  const skip = (reason: string): MerchantListingWriteResult => {
    logger.warn('Merchant listing write skipped', {
      productId: input.productId,
      retailerSlug: input.retailerSlug,
      reason,
    });
    return { outcome: 'skipped', reason };
  };

  if (input.fetchError) {
    return skip(`provider-error: ${input.fetchError}`);
  }
  const fetchedMs = new Date(input.fetchedAt).getTime();
  if (!Number.isFinite(fetchedMs)) {
    return skip('invalid-fetch-time: the fetch time is missing or not a valid date.');
  }
  const fetchedAt = new Date(fetchedMs).toISOString();

  const skuCheck = validateMerchantSku(input.retailerSlug, input.sku ?? '');
  if (!skuCheck.valid) {
    return skip(`invalid-sku: ${skuCheck.reason ?? 'the merchant SKU is not valid.'}`);
  }
  const urlCheck = validateMerchantUrl(input.retailerSlug, input.url ?? '');
  if (!urlCheck.valid) {
    return skip(`invalid-url: ${urlCheck.reason ?? 'the product URL is not valid.'}`);
  }
  if (typeof input.price !== 'number' || !Number.isFinite(input.price) || input.price <= 0) {
    return skip('invalid-price: no positive price was observed.');
  }
  const currencyCode = (input.currency ?? '').trim().toUpperCase();
  if (!isCurrencyCode(currencyCode)) {
    return skip(`unknown-currency: "${input.currency ?? 'none'}" is not a supported code.`);
  }

  // Phase 2 (orphan prevention, 2026-11-24): product-existence
  // validation, mirroring the attach route's "Unknown product"
  // check. This writer used to perform NO product check at all —
  // with the live product FK missing it could insert a listing
  // for a product that does not exist, silently. A missing
  // product is a REJECTION, not a skip: it fails loudly
  // (logger.error + an `audit_logs` row) and writes nothing.
  // A lookup error fails closed the same way — never "assume it
  // exists".
  const productCheck = await assertProductExists(supabase, input.productId);
  if (!productCheck.exists) {
    const reason =
      `unknown-product: no products row for "${input.productId}"` +
      (productCheck.error ? ` (lookup failed: ${productCheck.error})` : '') +
      ' — the listing was not written.';
    logger.error('Merchant listing write rejected: unknown product', {
      productId: input.productId,
      retailerSlug: input.retailerSlug,
      reason,
    });
    await logRejectedOrphanListing(supabase, {
      productId: input.productId,
      merchantId: input.retailerId,
      source: 'merchant-feed',
      reason,
    });
    return { outcome: 'rejected', reason };
  }

  const { data: currencyRows, error: currencyError } = (await supabase
    .from('currencies')
    .select('id')
    .eq('code', currencyCode)) as unknown as {
    data: Array<{ id: string }> | null;
    error: DbError;
  };
  if (currencyError) {
    return skip(`currency-lookup-failed: ${currencyError.message}`);
  }
  const currencyId = (currencyRows ?? [])[0]?.id ?? null;
  if (!currencyId) {
    return skip(`unknown-currency: no currencies row for "${currencyCode}".`);
  }

  const availability = input.availability ?? 'unknown';
  const row: Record<string, unknown> = {
    price: input.price,
    currency_id: currencyId,
    url: input.url,
    merchant_sku: input.sku,
    availability,
    // The boolean cannot express "unknown" and the price lookup
    // filters on it (see intake): only a known out-of-stock
    // listing reads false.
    in_stock: availability !== 'out_of_stock',
    updated_at: fetchedAt,
    last_synced_at: fetchedAt,
  };
  const stamp = {
    // Phase 4 (security, H5): provenance only — the row records
    // WHERE the price came from ('merchant-feed'), not that it is
    // verified. Only markProductVerified confers 'verified', on
    // this row as well as the rollup, after the gate passes.
    price_verification_status: 'unverified',
    price_source: 'merchant-feed',
    price_verified_at: null,
  };

  // Existing row for the pair (including a soft-deleted one — the
  // UNIQUE(merchant_id, product_id) constraint counts it, so a
  // deleted row is revived by update, never re-inserted).
  const { data: existingRows, error: existingError } = (await supabase
    .from('merchant_products')
    .select('id, deleted_at')
    .eq('product_id', input.productId)
    .eq('merchant_id', input.retailerId)) as unknown as {
    data: Array<{ id: string; deleted_at?: string | null }> | null;
    error: DbError;
  };
  if (existingError) {
    return skip(`listing-lookup-failed: ${existingError.message}`);
  }
  const existing = (existingRows ?? [])[0] ?? null;

  if (existing) {
    const { error } = await writeWithStampRetry(async (withStamp) => {
      const res = (await supabase
        .from('merchant_products')
        .update({
          ...row,
          // Revive a soft-deleted row for the pair instead of
          // leaving a dead row beside a live listing.
          deleted_at: null,
          ...(withStamp ? stamp : {}),
        })
        .eq('id', existing.id)) as unknown as { error: DbError };
      return { error: res.error };
    });
    if (error) {
      return skip(`listing-update-failed: ${error.message}`);
    }
    return { outcome: 'updated', merchantProductId: existing.id };
  }

  const { data: inserted, error } = await writeWithStampRetry(async (withStamp) => {
    const res = (await supabase.from('merchant_products').insert({
      product_id: input.productId,
      merchant_id: input.retailerId,
      ...row,
      ...(withStamp ? stamp : {}),
    })) as unknown as {
      data: Array<{ id: string }> | null;
      error: DbError;
    };
    return { error: res.error, data: res.data };
  });
  if (error) {
    return skip(`listing-insert-failed: ${error.message}`);
  }
  // The insert returns no rows without a select; the id is
  // best-effort (present when the client returns it).
  const insertedId = (inserted ?? [])[0]?.id ?? undefined;
  return { outcome: 'inserted', merchantProductId: insertedId };
}
