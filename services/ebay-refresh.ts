/**
 * Section 15, P1-9 — eBay as the FIRST live price source (P1-2, P1-10).
 *
 * Until now the refresh chain re-read the database and re-recorded
 * it: nothing ever fetched a live price. This step runs FIRST in
 * POST /api/v1/prices/refresh (step 0), before refreshTrackedPrices,
 * so the recorded-price steps below it finally have fresh input:
 *
 *   per due product → eBay Browse search → keyword match → upsert
 *   merchant_products (eBay row) + data_freshness / next_refresh_at
 *   via the freshness policy layer.
 *
 * MATCHING IS SCORED (FINAL 100%, F-P1-43 — was keyword-only):
 * each listing is scored by services/ebay-matching.ts
 * (scoreEbayListingMatch): name-token coverage + brand tokens +
 * GTIN when both sides carry one + normalized model when the
 * product carries one, with hard vetoes on a GTIN mismatch, a
 * model mismatch, a model-year token the product does not carry,
 * and accessory words. Only a score >= 0.85 auto-matches; below
 * it the listing is skipped as `skippedMismatch` and the score
 * is recorded on the per-product result for manual review. The
 * cheapest AUTO-matching listing wins (Browse already returns
 * cheapest-first). On ANY doubt the product is SKIPPED — a
 * wrong-product price is never recorded.
 *
 * MATCH CONFIDENCE IS PERSISTED (FINAL 100%, F-P1-12): the
 * winning match's confidence + matched-by are written onto the
 * merchant_products row when the match_confidence / matched_by
 * columns exist, and honestly dropped (42703 retry) when they do
 * not. The per-product result also carries them in-memory.
 *
 * HONEST LABELLING (non-negotiable):
 *   - NO price_history rows for eBay listings: a single snapshot
 *     of an ephemeral asking price is not a history. (History
 *     rows are written only by refreshTrackedPrices, from the
 *     recorded merchant_products rows, on change — the eBay row
 *     feeds that step like any other merchant row.)
 *   - NO Deal Score, NO "lowest ever", NO price-drop alerts on
 *     eBay rows. The product page labels the row "Live eBay asking
 *     price, checked <timestamp>" with data_freshness set at the
 *     moment of this check; a listing that later vanishes never
 *     triggers an alert (there is no history row to compare).
 *   - A vanished listing is simply not re-found next run: the old
 *     merchant_products row keeps its last checked price until
 *     the next successful check replaces it.
 *
 * DESIGN DECISION — eBay checks are INVISIBLE to history-based
 * features (Final 100% — F-P2-19, deliberate, NOT a bug to fix
 * silently): because no price_history row is written here, a live
 * eBay check moves `data_freshness` + the verified stamp but the
 * trend, forecast, and deal validation never see the live price —
 * they read price_history only. The eBay row DOES feed
 * refreshTrackedPrices on the next run (it inserts a history row
 * when the recorded price changed), so the live price reaches
 * history one refresh later, as a recorded price — never as the
 * live check itself. OPEN OWNER/DESIGN DECISION (recorded, not
 * decided here): record each eBay snapshot as a history point
 * (`source: 'ebay-browse-api'`) so history-based features see
 * live checks immediately, or accept the one-refresh delay. Until
 * the owner decides, the write behaviour MUST NOT change — the
 * decision is surfaced instead: EBAY_PRICE_HISTORY_NOTE travels
 * on every EbayRefreshResult (and therefore on every refresh-run
 * response), and docs/price-data-pipeline.md states it.
 *
 * ISOLATION (P1-2): per-product try/catch — one product's failure
 * never stops the others — plus a 10s timeout inside the adapter
 * and a retry (transient 429/5xx, up to 3 attempts, 500ms/1s
 * backoff). The whole step never throws: on an unexpected error
 * it returns `status: 'unavailable'` and the refresh route
 * degrades to "eBay unavailable, continued on recorded prices"
 * — the run NEVER fails because eBay did.
 *
 * MERCHANT ROW (owner-gated): the eBay `merchants` row does not
 * exist in the live DB (seed has eBay only in `retailers`). The
 * upsert fails honestly with `status: 'merchant-missing'` when
 * the row is absent — merchants are NEVER auto-created.
 *
 * BUDGET: every search attempt reserves one call from the global
 * daily budget (services/ebay-budget.ts, cap 4,500). At the cap
 * the run stops with `budgetExhausted: true`. Refresh math:
 * 4 runs/day × 10 products × 1 call ≈ 40 calls/day (~0.8% of
 * the 5,000/day free tier) — trivially safe while refresh is the
 * only caller; the public search + admin preview share the same
 * counter, so the cap still holds when they are used.
 */

import type { AnySupabaseClient } from '@/lib/supabase/types';
import { logger } from '@/lib/config/logger';
import { logApiError } from '@/lib/api/error-logging';
import {
  searchEbayListings,
  type EbaySearchResult,
} from './ebay-browse';
import {
  getProductsDueForRefresh,
  markProductRefreshed,
  markProductRefreshFailed,
  type RefreshPriority,
} from './freshness';
import { reserveEbayDailyCall, refundEbayDailyCall } from './ebay-budget';
import { markProductSuccessfullyUpdated } from './last-successful-update';
import { scoreEbayListingMatch } from './ebay-matching';
import { writeListingMatchConfidenceByProduct } from './merchant-listing-match';
import { recordProviderHealthAttempt } from './provider-health';
import { matchListingToVariant } from './pipeline/variants';
import { markProductVerified } from './price-verification';
import {
  assertProductExists,
  logRejectedOrphanListing,
} from './merchant-integrity';

type FetchFn = typeof fetch;

export type EbayRefreshStatus =
  | 'ok'
  | 'not-configured'
  | 'merchant-missing'
  | 'budget-exhausted'
  | 'unavailable';

/**
 * Final 100% — F-P2-19: the design decision, in one string that
 * travels on every refresh result. eBay live checks deliberately
 * write NO price_history row (a single snapshot of an ephemeral
 * asking price is not a history), so trend, forecast, and deal
 * validation — all history-based — never see a live eBay price
 * until refreshTrackedPrices records it on a later run. OPEN
 * owner/design decision: record each snapshot as a history point
 * (source 'ebay-browse-api') or accept the one-refresh delay.
 * The write behaviour must not change silently; the decision is
 * surfaced here, in the refresh-run response, and in
 * docs/price-data-pipeline.md.
 */
export const EBAY_PRICE_HISTORY_NOTE =
  'eBay live checks write no price_history row by design (a single snapshot of an ephemeral asking price is not a history), so trend, forecast, and deal validation do not see a live eBay price until a later refresh records it. Open owner/design decision: record each eBay snapshot as a history point (source ebay-browse-api) or accept the one-refresh delay.';

export type EbayProductOutcome =
  | 'updated'
  | 'inserted'
  | 'skipped-mismatch'
  | 'skipped-no-listing'
  | 'skipped-unknown-currency'
  | 'failed';

export interface EbayRefreshProductResult {
  productId: string;
  slug: string;
  outcome: EbayProductOutcome;
  price?: number;
  currency?: string;
  /**
   * Cycle 3 (M-66): the verification stamp's failure reason for
   * this product, when `markProductVerified` refused or failed
   * after the price row was written. Absent when the stamp
   * succeeded (or never ran — skipped/failed outcomes). The
   * price is live-checked either way; only the 'verified' stamp
   * is missing, and the run result counts it separately
   * (see `EbayRefreshResult.verificationFailures`) instead of
   * reporting the product as verified.
   */
  verificationError?: string;
  /**
   * FINAL 100% (F-P1-12): the scored match behind this outcome
   * (0–1 over the available legs), or null when no listing was
   * scored / matched. Never a guessed number.
   */
  matchConfidence?: number | null;
  /** Which leg carried the match ('gtin' | 'model' | 'name-brand' | ...). */
  matchedBy?: string | null;
  /** True when the best listing scored below the auto threshold and needs manual review. */
  matchReviewRequired?: boolean;
  /** Variant the listing matched, when the product has variants (F-P1-47). */
  variantId?: string | null;
  variantMatchedBy?: string | null;
}

export interface EbayRefreshResult {
  status: EbayRefreshStatus;
  checked: number;
  updated: number;
  inserted: number;
  skippedMismatch: number;
  skippedNoListing: number;
  skippedUnknownCurrency: number;
  /**
   * Sections 21–25, Stage D — the unknown currency codes behind
   * `skippedUnknownCurrency`. An unknown-currency listing is
   * skipped explicitly (never recorded as USD); the codes are
   * listed here so the admin can see WHAT was skipped, not just
   * how many.
   */
  skippedUnknownCurrencyCurrencies: string[];
  failed: number;
  budgetExhausted: boolean;
  /**
   * Cycle 3 (M-66): products whose live price was written but
   * whose verification stamp failed (gate refusal, missing
   * columns, or a failed stamp update). The price row is real;
   * only the 'verified' stamp is missing. Counted separately
   * from `failed` so the run never reports a live-checked
   * product as failed, and never reports it as verified either
   * — the per-product reason rides `verificationError` on the
   * product entry. The intake-approve path already surfaces its
   * gate outcomes per product (app/api/v1/admin/intake/route.ts);
   * this is the refresh chain's equivalent.
   */
  verificationFailures: number;
  /**
   * Sections 21–25, Stage D — budget units refunded this run
   * for calls that ultimately failed (see `refreshOneProduct`).
   * A failed call must not consume daily budget.
   */
  budgetRefunded: number;
  error?: string;
  /**
   * Final 100% — F-P2-19: EBAY_PRICE_HISTORY_NOTE, on every
   * result, so any consumer of a refresh run can see that eBay
   * live checks are invisible to history-based features — and
   * that this is a deliberate design decision awaiting an owner
   * call, not a missing write.
   */
  historyNote: string;
  products: EbayRefreshProductResult[];
}

export type EbaySearchFn = (
  query: string,
  options?: { limit?: number; fetchFn?: FetchFn }
) => Promise<EbaySearchResult>;

const MAX_PRODUCTS_PER_RUN = 10;
const SEARCH_LIMIT = 5;
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [500, 1000];

/**
 * FINAL 100% (F-P1-43): the accessory-word list and tokenizer
 * moved to services/ebay-matching.ts, where they are vetoes
 * inside the scored matcher instead of the whole match.
 */

/**
 * Legacy boolean matcher, kept for its existing callers/tests.
 * FINAL 100% (F-P1-43): it now delegates to the scored matcher
 * (services/ebay-matching.ts) — `true` exactly when the scored
 * decision is 'auto'. Keyword containment alone no longer
 * matches: a different model year, a GTIN mismatch, or a model
 * mismatch now vetoes.
 */
export function ebayListingMatchesProduct(
  productName: string,
  productBrand: string | null,
  listingTitle: string
): boolean {
  return (
    scoreEbayListingMatch({ productName, productBrand, listingTitle }).decision === 'auto'
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const ZERO_RESULT: EbayRefreshResult = {
  status: 'ok',
  checked: 0,
  updated: 0,
  inserted: 0,
  skippedMismatch: 0,
  skippedNoListing: 0,
  skippedUnknownCurrency: 0,
  skippedUnknownCurrencyCurrencies: [],
  failed: 0,
  budgetExhausted: false,
  verificationFailures: 0,
  budgetRefunded: 0,
  historyNote: EBAY_PRICE_HISTORY_NOTE,
  products: [],
};

export async function refreshEbayPrices(
  supabase: AnySupabaseClient,
  options?: {
    searchFn?: EbaySearchFn;
    fetchFn?: FetchFn;
    /** Test-only: skip the real sleeps between retries. */
    noRetryDelay?: boolean;
  }
): Promise<EbayRefreshResult> {
  const result: EbayRefreshResult = {
    ...ZERO_RESULT,
    products: [],
  };
  const startedAt = Date.now();
  try {
    const inner = await refreshEbayPricesInner(supabase, result, options);
    // Section 20, §12 #52 + FINAL 100% (F-P2-04) — health is
    // written on BOTH trails for every outcome via
    // recordProviderHealthAttempt (services/provider-health.ts):
    // `data_sources.last_sync_*` is stamped on success AND on
    // failure (a failed sync has a timestamp too); the
    // `provider_health` trail keeps its Section 20 semantics —
    // only real attempts are recorded there ('ok' with at least
    // one product checked is a success; 'unavailable' is a
    // failure; 'not-configured', 'merchant-missing' and
    // 'budget-exhausted' are config/cap states, not provider
    // health, and are not recorded on that trail).
    const includeProviderHealth =
      (inner.checked > 0 && inner.status === 'ok') || inner.status === 'unavailable';
    await recordProviderHealthAttempt(supabase, {
      providerKey: 'ebay',
      outcome: inner.status === 'ok' ? 'success' : 'failed',
      error: inner.status === 'ok' ? undefined : (inner.error ?? `eBay refresh ended: ${inner.status}`),
      recordsChecked: inner.checked,
      responseMs: Date.now() - startedAt,
      includeProviderHealth,
    });
    return inner;
  } catch (err) {
    // The step never throws: an unexpected failure degrades the
    // run instead of failing it (the refresh route reports this
    // status and continues on recorded prices).
    logger.warn('refreshEbayPrices: unexpected failure', {
      error: String(err),
    });
    // Section 20, §12 #53 — an unexpected refresh failure is a
    // server error: it belongs in error_log, not just the warn log.
    logApiError(err, {
      route: 'ebay-refresh',
      status: 500,
      context: { phase: 'unexpected-failure' },
    });
    await recordProviderHealthAttempt(supabase, {
      providerKey: 'ebay',
      outcome: 'failed',
      error: String(err).slice(0, 500),
      responseMs: Date.now() - startedAt,
      includeProviderHealth: true,
    });
    result.status = 'unavailable';
    result.error = err instanceof Error ? err.message : String(err);
    return result;
  }
}

/** True when the error means "column does not exist" (Postgres 42703). */
function isUndefinedColumnError(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '42703';
}

/**
 * Section 20, §12 #25 — the provenance stamp for a live-checked
 * eBay row (migration 045 columns on merchant_products). A row
 * written by a real Browse check records its source
 * ('ebay-browse-api') and its sync time — never the 'unverified'
 * / 'manual-intake' defaults a pre-045 row carries.
 *
 * Phase 4 (security, H5): the stamp is 'unverified' with no
 * verified_at. The fetch is real, but verification is the gate's
 * job: `markProductVerified` (called after this write) confers
 * 'verified' on this row as well as the products rollup, only
 * after every required leg passes. Stamping 'verified' here let
 * a gate-refused product display as verified, because the public
 * read path surfaces the ROW's status.
 */
function ebayVerificationStamp(nowIso: string): {
  price_verification_status: 'unverified';
  price_source: 'ebay-browse-api';
  price_verified_at: null;
  last_synced_at: string;
} {
  return {
    price_verification_status: 'unverified',
    price_source: 'ebay-browse-api',
    price_verified_at: null,
    last_synced_at: nowIso,
  };
}

/**
 * Run a merchant_products write with the 045 stamp, retrying
 * WITHOUT the stamped columns on 42703 (migration 045 unapplied)
 * — the same fail-safe pattern as services/products.ts:115-130.
 * Any other error is returned as-is; the caller decides.
 */
async function writeEbayMerchantRow(
  write: (withStamp: boolean) => Promise<{
    error: { code?: string; message: string } | null;
  }>
): Promise<{ error: { code?: string; message: string } | null }> {
  const first = await write(true);
  if (first.error && isUndefinedColumnError(first.error)) {
    return write(false);
  }
  return first;
}

async function refreshEbayPricesInner(
  supabase: AnySupabaseClient,
  result: EbayRefreshResult,
  options?: {
    searchFn?: EbaySearchFn;
    fetchFn?: FetchFn;
    noRetryDelay?: boolean;
  }
): Promise<EbayRefreshResult> {
  const searchFn: EbaySearchFn =
    options?.searchFn ??
    ((query, opts) =>
      searchEbayListings(query, {
        limit: opts?.limit ?? SEARCH_LIMIT,
        fetchFn: options?.fetchFn,
      }));

  // The eBay merchants row must exist first. It does not in the
  // live DB today (owner-gated: the owner creates it via SQL).
  // Never auto-create it — fail honestly instead.
  const { data: merchant, error: merchantError } = await supabase
    .from('merchants')
    .select('id, slug')
    .eq('slug', 'ebay')
    .maybeSingle();
  if (merchantError || !merchant) {
    result.status = 'merchant-missing';
    result.error =
      'eBay merchant row is missing from the merchants table — the owner must create it via SQL; merchants are never auto-created';
    logger.warn('refreshEbayPrices: eBay merchant row missing', {
      error: merchantError?.message,
    });
    return result;
  }
  const ebayMerchantId = (merchant as { id: string }).id;

  const { data: currencyRows } = await supabase
    .from('currencies')
    .select('id, code');
  const currencyIdByCode = new Map<string, string>();
  for (const c of (currencyRows ?? []) as Array<{ id: string; code: string }>) {
    currencyIdByCode.set(c.code.trim().toUpperCase(), c.id);
  }

  // P1-10: the freshness policy layer decides which products are
  // due. Seeded rows have next_refresh_at defaulting to now(), so
  // the whole 10-product catalog is due on the first runs, then
  // each product becomes due again 6h after its last check.
  const due = await getProductsDueForRefresh(supabase, MAX_PRODUCTS_PER_RUN);
  if (due.length === 0) return result;
  const dueIds = due.map((d) => d.id);
  const { data: productRows, error: productError } = await supabase
    .from('products')
    .select('id, name, slug, brand, gtin, refresh_priority')
    .in('id', dueIds);
  if (productError || !productRows) {
    result.status = 'unavailable';
    result.error = `Could not load due products: ${productError?.message ?? 'no rows returned'}`;
    return result;
  }
  // FINAL 100% (F-P1-45/F-P1-46): the model numbers for the due
  // products, best-effort in one read. The model_number column
  // exists only after migration 055 is applied — a failed read
  // means "no model leg available", never a failed run.
  const modelById = new Map<string, string | null>();
  try {
    const { data: modelRows, error: modelError } = await supabase
      .from('products')
      .select('id, model_number')
      .in('id', dueIds);
    if (!modelError && modelRows) {
      for (const row of modelRows as Array<{ id: string; model_number: string | null }>) {
        modelById.set(row.id, row.model_number);
      }
    }
  } catch {
    // Best-effort only: matching proceeds without the model leg.
  }
  // Keep the policy layer's due order (priority, then oldest).
  const byId = new Map(
    (productRows as Array<{
      id: string;
      name: string;
      slug: string;
      brand: string | null;
      gtin: string | null;
      refresh_priority: number;
    }>).map((p) => [p.id, { ...p, modelNumber: modelById.get(p.id) ?? null }])
  );
  const products = dueIds
    .map((id) => byId.get(id))
    .filter((p): p is NonNullable<typeof p> => Boolean(p))
    .slice(0, MAX_PRODUCTS_PER_RUN);

  for (const product of products) {
    result.checked += 1;
    try {
      const outcome = await refreshOneProduct(
        supabase,
        searchFn,
        ebayMerchantId,
        currencyIdByCode,
        product,
        result,
        options?.noRetryDelay ?? false
      );
      if (outcome === 'budget-exhausted') {
        result.budgetExhausted = true;
        result.status = 'budget-exhausted';
        break;
      }
      if (outcome === 'not-configured') {
        result.status = 'not-configured';
        result.error =
          'eBay is not configured (EBAY_CLIENT_ID / EBAY_CLIENT_SECRET missing)';
        break;
      }
    } catch (err) {
      logger.warn('refreshEbayPrices: product failed', {
        productId: product.id,
        error: String(err),
      });
      result.failed += 1;
      result.products.push({
        productId: product.id,
        slug: product.slug,
        outcome: 'failed',
      });
      try {
        await markProductRefreshFailed(supabase, product.id, {
          reason: `refreshEbayPrices failed: ${String(err)}`,
          productName: product.name,
          productSlug: product.slug,
        });
      } catch {
        // Freshness bookkeeping must never fail the product.
      }
    }
  }

  return result;
}

/**
 * One product: reserve budget, search (with retries on transient
 * failures), match, upsert. Returns 'budget-exhausted' /
 * 'not-configured' when the whole run must stop, otherwise the
 * per-product outcome (already counted into `result`).
 */
async function refreshOneProduct(
  supabase: AnySupabaseClient,
  searchFn: EbaySearchFn,
  ebayMerchantId: string,
  currencyIdByCode: Map<string, string>,
  product: {
    id: string;
    name: string;
    slug: string;
    brand: string | null;
    gtin?: string | null;
    modelNumber?: string | null;
    refresh_priority: number;
  },
  result: EbayRefreshResult,
  noRetryDelay: boolean
): Promise<EbayProductOutcome | 'budget-exhausted' | 'not-configured'> {
  const push = (
    outcome: EbayProductOutcome,
    price?: number,
    currency?: string,
    extra?: Partial<
      Pick<
        EbayRefreshProductResult,
        'matchConfidence' | 'matchedBy' | 'matchReviewRequired' | 'variantId' | 'variantMatchedBy' | 'verificationError'
      >
    >
  ): EbayProductOutcome => {
    result.products.push({
      productId: product.id,
      slug: product.slug,
      outcome,
      ...(price !== undefined ? { price } : {}),
      ...(currency ? { currency } : {}),
      ...(extra ?? {}),
    });
    return outcome;
  };

  // Search cheapest-first for the product name. One call per
  // attempt; every attempt reserves from the daily budget first.
  // Sections 21–25, Stage D — a reservation is REFUNDED when
  // the call it paid for ultimately fails: a failed eBay call
  // must not consume daily budget. `reservedUnits` counts the
  // reservations spent on this product's attempts; every early
  // return that means "no successful call happened" refunds
  // them (search failed after retries, not-configured before
  // any call ran, budget-exhausted on a later attempt after an
  // earlier attempt failed). A successful search keeps its
  // reservation — the call reached eBay.
  let search: EbaySearchResult | null = null;
  let reservedUnits = 0;
  const refundReserved = async (): Promise<void> => {
    if (reservedUnits <= 0) return;
    try {
      const refund = await refundEbayDailyCall(supabase, { units: reservedUnits });
      if (refund.refunded) result.budgetRefunded += reservedUnits;
    } catch {
      // Best-effort: a failed refund never fails the product.
    }
    reservedUnits = 0;
  };
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const budget = await reserveEbayDailyCall(supabase);
    if (!budget.allowed) {
      await refundReserved();
      return 'budget-exhausted';
    }
    reservedUnits += 1;
    search = await searchFn(product.name, { limit: SEARCH_LIMIT });
    if (search.ok) break;
    if (search.reason === 'not-configured') {
      await refundReserved();
      return 'not-configured';
    }
    // Transient only: 429 / 5xx surface as 'rate-limited' /
    // 'api-error'. Retry twice, then treat the product as failed.
    if (attempt < MAX_ATTEMPTS - 1) {
      const delay = RETRY_DELAYS_MS[attempt] ?? 1000;
      if (!noRetryDelay) await sleep(delay);
      continue;
    }
  }
  if (!search || !search.ok) {
    await refundReserved();
    result.failed += 1;
    // Section 20, §12 #53 — a failed live fetch after all
    // retries is a server error: it belongs in error_log.
    logApiError(
      new Error(
        `eBay search failed (${search ? search.reason : 'no result'}) after ${MAX_ATTEMPTS} attempts`
      ),
      { route: 'ebay-refresh', status: 502, context: { productId: product.id } }
    );
    try {
      await markProductRefreshFailed(supabase, product.id, {
        reason: search
          ? `eBay search failed (${search.reason}) after ${MAX_ATTEMPTS} attempts`
          : 'eBay search failed (no result)',
        productName: product.name,
        productSlug: product.slug,
      });
    } catch {
      // Freshness bookkeeping must never fail the product.
    }
    return push('failed');
  }

  if (search.listings.length === 0) {
    result.skippedNoListing += 1;
    return push('skipped-no-listing');
  }

  // FINAL 100% (F-P1-43/F-P1-12): SCORED matching. Every priced
  // listing is scored (name coverage + brand + GTIN + normalized
  // model, with vetoes); only an 'auto' decision matches. The
  // best-scoring listing wins; a best score below the auto
  // threshold is recorded on the per-product result
  // (matchReviewRequired) instead of being silently skipped, so
  // an admin can review it. A vetoed listing never matches.
  const scored = search.listings
    .filter((l) => l.price !== null)
    .map((l) => ({
      listing: l,
      score: scoreEbayListingMatch({
        productName: product.name,
        productBrand: product.brand,
        productModel: product.modelNumber ?? null,
        productGtin: product.gtin ?? null,
        listingTitle: l.title,
        listingGtin: l.gtin ?? null,
      }),
    }))
    .sort((a, b) => (b.score.score ?? -1) - (a.score.score ?? -1));
  const bestScored = scored[0];
  const match = bestScored && bestScored.score.decision === 'auto' ? bestScored.listing : undefined;
  const matchInfo = bestScored
    ? {
        matchConfidence: bestScored.score.confidence,
        matchedBy: bestScored.score.matchedBy,
        matchReviewRequired: bestScored.score.decision === 'review',
      }
    : { matchConfidence: null, matchedBy: null, matchReviewRequired: false };
  if (!match) {
    result.skippedMismatch += 1;
    if (bestScored) {
      logger.warn('refreshEbayPrices: best eBay listing did not auto-match', {
        productId: product.id,
        decision: bestScored.score.decision,
        score: bestScored.score.score,
        reasons: bestScored.score.reasons,
      });
    }
    const entry: EbayRefreshProductResult = {
      productId: product.id,
      slug: product.slug,
      outcome: 'skipped-mismatch',
      ...matchInfo,
    };
    result.products.push(entry);
    return 'skipped-mismatch';
  }

  // FINAL 100% (F-P1-47): variant matching. When the product
  // has stored variants, the matched listing is matched to a
  // variant (SKU -> GTIN -> model -> attributes). Honest-empty
  // when there are no variants: the listing attaches to the
  // product, and variantId stays null.
  let variantId: string | null = null;
  let variantMatchedBy: string | null = null;
  try {
    const { data: variantRows, error: variantError } = await supabase
      .from('product_variants')
      .select('id, sku, gtin, attributes')
      .eq('product_id', product.id)
      .is('deleted_at', null);
    if (!variantError && variantRows && variantRows.length > 0) {
      const variantMatch = matchListingToVariant(
        { sku: match.itemId, gtin: match.gtin ?? null, modelNumber: product.modelNumber ?? null },
        (variantRows as Array<Record<string, unknown>>).map((row) => ({
          id: String(row.id),
          sku: (row.sku as string | null) ?? null,
          gtin: (row.gtin as string | null) ?? null,
          attributes: (row.attributes as Record<string, unknown>) ?? {},
        }))
      );
      if (variantMatch.variant) {
        variantId = variantMatch.variant.id;
        variantMatchedBy = variantMatch.matchedBy;
      }
    }
  } catch {
    // Best-effort only: variant matching never fails the product match.
  }

  // Phase 4 (security, H4): a listing with NO currency is
  // skipped, never defaulted to USD. The old
  // `(match.currency ?? 'USD')` let a currency-less eBay row be
  // recorded — and stamped verified — as dollars. The skip is
  // explicit: the unknown code is recorded on the per-product
  // entry AND in the run-level list, so the admin sees what
  // was skipped. The listing is never recorded as USD.
  const rawCurrency =
    typeof match.currency === 'string' && match.currency.trim() !== ''
      ? match.currency.trim()
      : null;
  if (rawCurrency === null) {
    result.skippedUnknownCurrency += 1;
    logger.warn('refreshEbayPrices: no currency on eBay listing', {
      productId: product.id,
    });
    return push('skipped-unknown-currency');
  }
  const currency = rawCurrency.toUpperCase();
  const currencyId = currencyIdByCode.get(currency);
  if (!currencyId) {
    result.skippedUnknownCurrency += 1;
    // Sections 21–25, Stage D — the skip is explicit, not
    // silent: the unknown code is recorded on the per-product
    // entry AND in the run-level list, so the admin sees what
    // was skipped. The listing is never recorded as USD.
    if (!result.skippedUnknownCurrencyCurrencies.includes(currency)) {
      result.skippedUnknownCurrencyCurrencies.push(currency);
    }
    logger.warn('refreshEbayPrices: unknown currency on eBay listing', {
      productId: product.id,
      currency,
    });
    return push('skipped-unknown-currency', undefined, currency);
  }

  // Phase 4 (security, H4): a $0 (or negative / non-finite)
  // price is a failed fetch, never a verified listing. A free /
  // placeholder eBay listing must not display as a verified $0
  // price.
  const price = match.price as number;
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
    result.failed += 1;
    logger.warn('refreshEbayPrices: non-positive price on eBay listing', {
      productId: product.id,
      price: match.price,
    });
    return push('failed');
  }
  const nowIso = new Date().toISOString();

  // Phase 2 (orphan prevention, 2026-11-24): product-existence
  // re-check before the listing write. The product was read from
  // `products` at the start of this run, so a missing row here
  // means it vanished mid-run (concurrent/out-of-band delete) —
  // with the live product FK missing, the insert below would
  // otherwise succeed and strand a dangling row. Loud failure:
  // the product counts as failed (never a silent skip), the
  // rejection is logged AND written to `audit_logs`, and nothing
  // is written. markProductRefreshFailed is deliberately NOT
  // called — there is no product row left to mark.
  const productCheck = await assertProductExists(supabase, product.id);
  if (!productCheck.exists) {
    const reason =
      `eBay refresh refused: product "${product.slug}" no longer exists` +
      (productCheck.error ? ` (product lookup failed: ${productCheck.error})` : '') +
      ' — no merchant listing written.';
    result.failed += 1;
    logger.warn('refreshEbayPrices: product vanished before merchant write', {
      productId: product.id,
      error: productCheck.error ?? 'product not found',
    });
    logApiError(new Error(reason), {
      route: 'ebay-refresh',
      status: 500,
      context: { productId: product.id, operation: 'product-existence-check' },
    });
    await logRejectedOrphanListing(supabase, {
      productId: product.id,
      merchantId: ebayMerchantId,
      source: 'ebay-browse-api',
      reason,
    });
    return push('failed');
  }

  // One eBay row per product: the latest live check wins. NO
  // price_history row is written here — a single snapshot of an
  // ephemeral asking price is not a history.
  const { data: existing } = await supabase
    .from('merchant_products')
    .select('id')
    .eq('product_id', product.id)
    .eq('merchant_id', ebayMerchantId)
    .maybeSingle();

  if (existing) {
    // Section 20, §12 #25 — the live check stamps the 045
    // verification columns; the 42703 retry keeps the row
    // writable while migration 045 is unapplied.
    const { error } = await writeEbayMerchantRow(async (withStamp) => {
      const patch: Record<string, unknown> = {
        price,
        currency_id: currencyId,
        url: match.itemWebUrl,
        merchant_sku: match.itemId,
        availability: 'in_stock',
        in_stock: true,
        updated_at: nowIso,
        // Phase 3 (gate wiring): the observation time is recorded
        // explicitly, never left to the DB default — the
        // verification gate reads last_synced_at/updated_at as the
        // price's observation time.
        last_synced_at: nowIso,
        ...(withStamp ? ebayVerificationStamp(nowIso) : {}),
      };
      const res = await supabase
        .from('merchant_products')
        .update(patch)
        .eq('id', (existing as { id: string }).id);
      return { error: res.error as { code?: string; message: string } | null };
    });
    if (error) {
      result.failed += 1;
      logger.warn('refreshEbayPrices: merchant_products update failed', {
        productId: product.id,
        error: error.message,
      });
      // Section 20, §12 #53 — a failed DB write is a server error.
      logApiError(new Error(`merchant_products update failed: ${error.message}`), {
        route: 'ebay-refresh',
        status: 500,
        context: { productId: product.id, operation: 'update' },
      });
      try {
        await markProductRefreshFailed(supabase, product.id, {
          reason: `merchant_products update failed: ${error.message}`,
          productName: product.name,
          productSlug: product.slug,
        });
      } catch {
        // Freshness bookkeeping must never fail the product.
      }
      return push('failed');
    }
    result.updated += 1;
  } else {
    const { error } = await writeEbayMerchantRow(async (withStamp) => {
      const row: Record<string, unknown> = {
        product_id: product.id,
        merchant_id: ebayMerchantId,
        price,
        currency_id: currencyId,
        url: match.itemWebUrl,
        merchant_sku: match.itemId,
        availability: 'in_stock',
        in_stock: true,
        // Phase 3 (gate wiring): the observation time is recorded
        // explicitly on insert, never left to the DB default — the
        // verification gate reads updated_at as the price's
        // observation time, and an insert without it would fail
        // the current-price leg.
        updated_at: nowIso,
        last_synced_at: nowIso,
        ...(withStamp ? ebayVerificationStamp(nowIso) : {}),
      };
      const res = await supabase.from('merchant_products').insert(row);
      return { error: res.error as { code?: string; message: string } | null };
    });
    if (error) {
      result.failed += 1;
      logger.warn('refreshEbayPrices: merchant_products insert failed', {
        productId: product.id,
        error: error.message,
      });
      // Section 20, §12 #53 — a failed DB write is a server error.
      logApiError(new Error(`merchant_products insert failed: ${error.message}`), {
        route: 'ebay-refresh',
        status: 500,
        context: { productId: product.id, operation: 'insert' },
      });
      try {
        await markProductRefreshFailed(supabase, product.id, {
          reason: `merchant_products insert failed: ${error.message}`,
          productName: product.name,
          productSlug: product.slug,
        });
      } catch {
        // Freshness bookkeeping must never fail the product.
      }
      return push('failed');
    }
    result.inserted += 1;
  }

  // P1-10: the live check stamps data_freshness + next_refresh_at
  // through the policy layer — this is what makes the "Live eBay
  // asking price, checked <timestamp>" label true.
  try {
    await markProductRefreshed(
      supabase,
      product.id,
      product.refresh_priority as RefreshPriority
    );
  } catch {
    // Freshness bookkeeping must never fail the product.
  }
  // FINAL 100% (F-P0-02): the live check re-verifies the PRODUCTS
  // rollup too. Until now the 'verified' stamp landed on the
  // merchant_products row only, and every public surface reads
  // the products rollup — so no refresh could ever make a product
  // 'verified'. The stamp carries the real Browse check time
  // (nowIso), never the approve time, and never fires without a
  // matched live listing (this code runs only after the upsert
  // above succeeded). Best-effort: 045 unapplied reports
  // columnsMissing, never fails the product.
  //
  // Cycle 3 (M-66): the stamp result is CHECKED, not swallowed.
  // A refused/failed stamp used to vanish inside this try/catch,
  // so a run reported success while no product was stamped
  // verified. The failure is now counted on the run result and
  // attached to the product entry — the price row stays live
  // (the check was real), but the product is never reported as
  // verified when the stamp did not land.
  let verificationError: string | undefined;
  try {
    const stamp = await markProductVerified(supabase, product.id, {
      source: 'ebay-browse-api',
      verifiedAt: nowIso,
    });
    if (!stamp.updated) {
      verificationError =
        stamp.columnsMissing
          ? 'Verification stamp not recorded: migration 045 columns are missing'
          : (stamp.error ?? 'Verification stamp failed');
      result.verificationFailures += 1;
      logger.warn('refreshEbayPrices: verification stamp failed', {
        productId: product.id,
        reason: verificationError,
      });
    }
  } catch (err) {
    // Verification bookkeeping must never fail the product — but
    // a stamp that threw is a failed stamp, not a silent one.
    verificationError = `Verification stamp failed: ${String(err)}`;
    result.verificationFailures += 1;
    logger.warn('refreshEbayPrices: verification stamp threw', {
      productId: product.id,
      error: String(err),
    });
  }
  // Sections 21–25, Stage D — a real provider response was
  // validated and saved (the merchant row above), so this is a
  // successful update, not just a check. Best-effort: the
  // writer never throws and reports column-missing until
  // migration 066 is applied.
  try {
    await markProductSuccessfullyUpdated(supabase, product.id, nowIso);
  } catch {
    // Freshness bookkeeping must never fail the product.
  }
  // FINAL 100% (F-P1-12): persist the match confidence on the
  // listing row (writes when the columns exist; honest null
  // otherwise). Best-effort: a missing column never fails the
  // product.
  if (matchInfo.matchConfidence !== null && matchInfo.matchConfidence !== undefined) {
    try {
      await writeListingMatchConfidenceByProduct(
        supabase,
        product.id,
        ebayMerchantId,
        matchInfo.matchConfidence,
        matchInfo.matchedBy ?? 'name-brand'
      );
    } catch {
      // Best-effort only.
    }
  }
  return push(existing ? 'updated' : 'inserted', price, currency, {
    ...matchInfo,
    ...(variantId ? { variantId, variantMatchedBy } : {}),
    ...(verificationError ? { verificationError } : {}),
  });
}
