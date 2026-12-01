/**
 * Price refresh worker — the missing "scraper" leg of price alerts.
 *
 * HONESTY NOTE (Section 20, §12 #7/#43): this worker does NOT
 * fetch anything live. It re-reads the lowest in-stock
 * `merchant_products` row from the database and records it into
 * `price_history` when it changed. Until now it also stamped
 * `data_freshness` / `next_refresh_at` on every run, which
 * presented a re-read of 11-day-old seed prices as a fresh live
 * check — that stamp is removed here. Only a real live check
 * (the eBay Browse leg, or a provider re-fetch through
 * services/pipeline-refresh.ts) may move `data_freshness`
 * forward, via `markProductRefreshed`. This worker records a
 * re-check only (`markProductRechecked`): the status clears, the
 * freshness stamp does not move, and the product stays due for
 * its next real check.
 *
 * Until now, POST /api/v1/alerts/check could only compare alerts with
 * price_history rows that already existed. If no new price row ever
 * arrived, a real price drop could never be noticed, no matter how
 * often the checker ran. This service closes that gap — without
 * scraping retailer websites directly and without inventing prices:
 *
 *   1. Collect the products users actually care about: distinct
 *      product_ids from active alerts + wishlist_items. Untouched
 *      catalog products are deliberately NOT refreshed, so a
 *      scheduled run stays bounded and free-tier friendly.
 *   2. For each, take every in-stock `merchant_products` row —
 *      that is the catalog's current known price per merchant, as
 *      last synced by the existing provider pipeline (Apify / CSV
 *      / merchant upload). FINAL 100% (F-P1-34): each merchant's
 *      row is recorded against its own retailer when it changed —
 *      the old code recorded only the lowest in-stock listing per
 *      product, so Best Buy (and any non-cheapest merchant) never
 *      got a history row. Live retailer scraping itself still
 *      belongs to that pipeline and still needs its provider keys;
 *      this worker does not add a second, unauthenticated scraper.
 *   3. Map the merchant to a retailer by slug. merchants and
 *      retailers are separate tables with the same slugs (see the
 *      seed comment in supabase/seed-demo-data.sql); price_history
 *      references retailers, so a merchant with no matching retailer
 *      slug is SKIPPED, never recorded against a wrong retailer.
 *   4. Append a price_history row ONLY when the price or availability
 *      differs from that product+retailer's latest row. Unchanged
 *      prices create no rows, so the trend graph never shows fake
 *      fluctuations from a scheduled run re-recording the same price.
 *
 * After this runs, the existing alert checker sees the new row and
 * fires, and notification-dispatch sends the Resend email — so the
 * full chain is: refresh -> check -> Resend, in one scheduled call
 * (see app/api/v1/prices/refresh/route.ts). Must run with the
 * service-role client: it reads alerts and wishlist_items across all
 * users, which owner-scoped RLS would hide from an anon client.
 *
 * ATOMICITY (Cycle 3, M-70) — no single transaction, by design of
 * the client: supabase-js has no multi-statement transaction, and
 * no `rpc()` exists in the refresh/pipeline code, so a mid-run
 * failure CAN leave a partial run (some products recorded, others
 * not). A single-RPC design would need a new Postgres function —
 * an owner-applied migration — and is not attempted here. What
 * holds instead is compensating idempotency, and it is the property
 * the run relies on:
 *
 *   - Every write is a single statement (atomic on its own).
 *   - The change check (step 4) is the idempotency key: a history
 *     row is inserted only when price/availability differ from
 *     that product+retailer's LATEST row. A re-run after a partial
 *     failure therefore records exactly the products the first run
 *     missed, and re-records nothing — it converges instead of
 *     duplicating (proven by the M-70 test in
 *     tests/final100-verification-spine.test.ts).
 *   - The per-product try/catch isolates failures: one product's
 *     insert failure marks that product failed and never stops the
 *     others, and the run result reports `failed` so the partial
 *     run is visible instead of reading as a clean success.
 *   - `markProductRechecked` (re-check stamp) is idempotent and
 *     re-runs for every touched product, so a product recorded
 *     before a crash still gets its failed status cleared on the
 *     next run.
 *
 * Known limit, stated plainly: the AI-cache invalidation runs
 * only in the run that inserts the new point. If the insert lands
 * but the invalidation itself fails, the next run sees the price
 * as unchanged and does not retry the invalidation — the stale AI
 * rows then live until the next price change (bounded by their
 * 7-day expires_at). That failure is COUNTED on the run result
 * (`aiInvalidationFailures`) and logged, so the partial state is
 * visible instead of silent — but retrying it needs durable
 * per-product invalidation state, which is out of scope for this
 * cycle. It is a visibility gap, not a duplicate or a wrong price.
 */

import type { AnySupabaseClient } from '@/lib/supabase/types';
import { logger } from '@/lib/config/logger';
import { logApiError } from '@/lib/api/error-logging';
import { invalidateAiForProduct } from '@/lib/cache/ai-invalidation';
import {
  markProductRechecked,
  markProductRefreshFailed,
} from './freshness';
import {
  assessPriceChange,
  insertPriceHistoryRow,
  type PriceHistoryPoint,
} from '@/services/price-history-quality';
import { flipStaleVerificationStatuses } from './price-verification';
import { resolveListingCurrency } from '@/services/refresh-currency';

export interface PriceRefreshResult {
  tracked: number;
  inserted: number;
  unchanged: number;
  skippedNoRetailer: number;
  skippedNoPrice: number;
  failed: number;
  /**
   * Sections 21–25, Stage D (item 4) — price rows recorded with
   * the currency explicitly assumed as USD because the merchant
   * row carried no resolvable currency_id (NULL on every seeded
   * row). The assumption is counted here, never silent.
   */
  currencyAssumedUsd: number;
  /**
   * Cycle 3 (M-70): products whose new price point landed but
   * whose AI-cache invalidation failed (the stored ai_summaries /
   * ai_predictions rows could not be deleted). The price is
   * recorded correctly; the stale AI rows are the partial state,
   * and the next run will not retry the invalidation (the price
   * then reads unchanged) — so the failure is counted here and
   * logged, never silent.
   */
  aiInvalidationFailures: number;
  /**
   * FINAL 100% (F-P1-30) — of the `currencyAssumedUsd` rows, how
   * many actually persisted the `currency_assumed` flag on the
   * price_history row. 0 while the flag's column does not exist
   * (no migration defines it yet) — the assumption is then
   * recorded only in this run result, never on the data. See
   * services/price-history-quality.ts.
   */
  currencyAssumedPersisted?: number;
  /** Distinct non-USD currencies recorded on this run's rows (never converted — see services/refresh-currency.ts). */
  nonUsdCurrencies: string[];
  /**
   * Section 15, P1-8: true when a source LOAD failed (alerts /
   * wishlist / merchant_products / price_history select returned an
   * error). The step must be reported as failed, never as a silent
   * `tracked: 0` success — a failed load means the tracked set is
   * unknown, not empty. `loadError` carries the first such error.
   * Per-row failures still land in `failed` and do NOT set this.
   */
  loadFailed: boolean;
  loadError?: string;
  /**
   * Section 20, §12 #68 — verified prices flipped to 'stale' by
   * this run (products rollup + merchant_products rows whose
   * price_verified_at aged past STALE_PRICE_DAYS). 0 while
   * migration 045 is unapplied (no columns to flip) — the flip
   * reports columns-missing, never an error.
   */
  staleFlipped: number;
  /**
   * Final 100% — F-P2-15 (notification path): price changes this
   * run assessed as suspicious (spike / fake-sale / inflation)
   * and stored flagged. The flag itself lives on the history row
   * (migration 057 `suspicious_change`); this count is the
   * notification — it rides the cron response (`refresh` result),
   * the stored run's step counts, and the admin refresh-runs page,
   * so an admin sees a new flag without opening the data-quality
   * review queue. 0 while no change was flagged.
   */
  suspiciousPriceChanges: number;
}

interface MerchantProductRow {
  product_id: string;
  merchant_id: string;
  price: number | string;
  availability: string | null;
  url: string | null;
  in_stock: boolean;
  /** Section 20, §12 #41 — the listing's own currency. NULL on
   *  every seeded row (the seed never recorded one); the insert
   *  below defaults explicitly to 'USD' when it is NULL. */
  currency_id: string | null;
  /**
   * Sections 21–25, Stage D (R3) — when this merchant price was
   * last written (the last time the value was observed by
   * whatever wrote it). A re-read records THIS as the row's
   * `observed_at`, never "now": re-reading a stored price does
   * not observe it again.
   */
  updated_at: string | null;
}

export interface PriceHistorySharedRow {
  product_id: string;
  retailer_id: string;
  price: number | string;
  availability: string;
  recorded_at: string;
}

/**
 * Section 18, item 31 — the rows the three refresh steps used to
 * read independently, fetched ONCE per run and passed down:
 *
 *   - `refreshTrackedPrices` (this file) read merchant_products +
 *     price_history for the alerts+wishlist set;
 *   - `recordAvailabilitySnapshots` (prices/refresh route) read
 *     merchant_products again for the alerts+wishlist+guest set;
 *   - `checkGuestEmailAlerts` (same route) read price_history
 *     again for the guest-alert set.
 *
 * The builder reads the tracked sets (alerts + wishlist + active
 * guest alerts, each limit 1000 — exactly the steps' own queries),
 * then ONE merchant_products read (no `in_stock` filter — the
 * refresh step filters in JS) and ONE price_history read
 * (`.limit(1000)`, newest first — the refresh step's exact shape;
 * the guest step's columns are a subset of it, same order, so
 * first-wins per product is identical).
 *
 * Returns null — and every step falls back to its own reads, with
 * its own load-failure behaviour exactly as before — when:
 *   - ANY tracked-set / merchant / history read errors or throws
 *     (a failed load must never silently become "no products");
 *   - the union exceeds SHARED_TRACKED_CAP (500): the steps' own
 *     500-capped slices would differ, so sharing would change
 *     which products each step sees.
 *
 * Truncation note: like each step's own read, the shared history
 * read is capped at 1000 rows, so in a catalog whose union has
 * >1000 history rows the newest-rows window is the union's, not
 * each step's own. The step still reports honestly what it did
 * (an insert instead of `unchanged` for a product whose latest row
 * fell outside the window) — the same class of behaviour the
 * per-step 1000 cap already had.
 */
export interface RefreshSharedReads {
  /** Alerts + wishlist product ids (the refresh step's own set), capped at 500. */
  refreshIds: string[];
  /** Alerts + wishlist + active guest alerts (the stock step's set), capped at 500. */
  stockIds: string[];
  /** Active guest-alert product ids. */
  guestProductIds: string[];
  /** merchant_products rows for stockIds — NO in_stock filter. */
  merchantRows: MerchantProductRow[];
  /** price_history rows for stockIds, newest first, limit 1000. */
  historyRows: PriceHistorySharedRow[];
}

const SHARED_TRACKED_CAP = 500;

export async function buildRefreshSharedReads(
  supabase: AnySupabaseClient
): Promise<RefreshSharedReads | null> {
  try {
    const alertIds = new Set<string>();
    const wishlistIds = new Set<string>();
    const guestIds = new Set<string>();

    const { data: alertRows, error: alertError } = await supabase
      .from('alerts')
      .select('product_id')
      .eq('active', true)
      .limit(1000);
    if (alertError) return null;
    for (const row of (alertRows ?? []) as Array<{ product_id: string }>) {
      if (row.product_id) alertIds.add(row.product_id);
    }

    const { data: wishlistRows, error: wishlistError } = await supabase
      .from('wishlist_items')
      .select('product_id')
      .limit(1000);
    if (wishlistError) return null;
    for (const row of (wishlistRows ?? []) as Array<{ product_id: string }>) {
      if (row.product_id) wishlistIds.add(row.product_id);
    }

    const { data: guestRows, error: guestError } = await supabase
      .from('guest_email_alerts')
      .select('product_id')
      .eq('active', true)
      .limit(1000);
    if (guestError) return null;
    for (const row of (guestRows ?? []) as Array<{ product_id: string }>) {
      if (row.product_id) guestIds.add(row.product_id);
    }

    const refreshIds = Array.from(new Set([...alertIds, ...wishlistIds])).slice(0, SHARED_TRACKED_CAP);
    const stockIds = Array.from(new Set([...alertIds, ...wishlistIds, ...guestIds]));
    // Above the cap the steps' own 500-slices differ — do not share.
    if (stockIds.length > SHARED_TRACKED_CAP) return null;
    const stockIdsCapped = stockIds.slice(0, SHARED_TRACKED_CAP);
    if (stockIdsCapped.length === 0) {
      return { refreshIds: [], stockIds: [], guestProductIds: [], merchantRows: [], historyRows: [] };
    }

    const { data: merchantRows, error: merchantError } = await supabase
      .from('merchant_products')
      .select('product_id, merchant_id, price, availability, url, in_stock, currency_id, updated_at')
      .in('product_id', stockIdsCapped)
      .is('deleted_at', null)
      .order('price', { ascending: true });
    if (merchantError || !merchantRows) return null;

    const { data: historyRows, error: historyError } = await supabase
      .from('price_history')
      .select('product_id, retailer_id, price, availability, recorded_at')
      .in('product_id', stockIdsCapped)
      .order('recorded_at', { ascending: false })
      .limit(1000);
    if (historyError) return null;

    return {
      refreshIds,
      stockIds: stockIdsCapped,
      guestProductIds: Array.from(guestIds),
      merchantRows: merchantRows as MerchantProductRow[],
      historyRows: (historyRows ?? []) as PriceHistorySharedRow[],
    };
  } catch {
    // Any throw (transport failure, missing table) → no sharing.
    return null;
  }
}

export async function refreshTrackedPrices(
  supabase: AnySupabaseClient,
  /** Section 18, item 31 — the run's shared reads (see
   *  buildRefreshSharedReads). When provided, the tracked-set,
   *  merchant_products and price_history reads below are skipped
   *  and the shared rows are filtered in JS. When null/omitted
   *  the step reads everything itself, exactly as before. */
  shared?: RefreshSharedReads | null
): Promise<PriceRefreshResult> {
  const result: PriceRefreshResult = {
    tracked: 0,
    inserted: 0,
    unchanged: 0,
    skippedNoRetailer: 0,
    skippedNoPrice: 0,
    failed: 0,
    currencyAssumedUsd: 0,
    currencyAssumedPersisted: 0,
    aiInvalidationFailures: 0,
    nonUsdCurrencies: [],
    loadFailed: false,
    staleFlipped: 0,
    suspiciousPriceChanges: 0,
  };

  // Section 20, §12 #68 — verified → stale runs first, before the
  // tracked-set early return below: a run with zero tracked
  // products must still age out verified prices, or a stale
  // verification would survive every empty run. Best-effort and
  // never throwing (the flip itself is fail-safe); a flip failure
  // is logged inside the flip and never fails this step.
  try {
    const flip = await flipStaleVerificationStatuses(supabase);
    result.staleFlipped = flip.flippedProducts + flip.flippedMerchantRows;
  } catch {
    // Staleness bookkeeping must never fail the refresh step.
  }

  const productIds = new Set<string>();

  // Section 15, P1-8: a failed select used to destructure `{ data }`
  // and silently treat it as "no alerts / no wishlist" — `tracked: 0`
  // + 200 "success". Check `error` now: a failed load marks the
  // whole step failed, but a load that DID succeed still contributes
  // its products, so one broken table cannot hide the other.
  // Section 18, item 31 — with shared reads the tracked set comes
  // from the builder (which already failed the share on any read
  // error, so no load failure can hide here).
  if (shared) {
    for (const id of shared.refreshIds) productIds.add(id);
  } else {
    const { data: alertRows, error: alertError } = await supabase
      .from('alerts')
      .select('product_id')
      .eq('active', true)
      .limit(1000);
    if (alertError) {
      logger.warn('refreshTrackedPrices: alerts query failed', {
        error: alertError.message,
      });
      // Section 20, §12 #53 — DB read failures in the refresh chain
      // reach error_log (server errors only, never validation).
      logApiError(new Error(`alerts query failed: ${alertError.message}`), {
        route: 'price-refresh',
        status: 500,
        context: { phase: 'load-alerts' },
      });
      result.loadFailed = true;
      result.loadError = `alerts: ${alertError.message}`;
    } else {
      for (const row of (alertRows ?? []) as Array<{ product_id: string }>) {
        if (row.product_id) productIds.add(row.product_id);
      }
    }

    const { data: wishlistRows, error: wishlistError } = await supabase
      .from('wishlist_items')
      .select('product_id')
      .limit(1000);
    if (wishlistError) {
      logger.warn('refreshTrackedPrices: wishlist query failed', {
        error: wishlistError.message,
      });
      logApiError(new Error(`wishlist query failed: ${wishlistError.message}`), {
        route: 'price-refresh',
        status: 500,
        context: { phase: 'load-wishlist' },
      });
      result.loadFailed = true;
      result.loadError =
        result.loadError ?? `wishlist_items: ${wishlistError.message}`;
    } else {
      for (const row of (wishlistRows ?? []) as Array<{ product_id: string }>) {
        if (row.product_id) productIds.add(row.product_id);
      }
    }
  }

  const ids = Array.from(productIds).slice(0, 500);
  result.tracked = ids.length;
  if (ids.length === 0) return result;

  // Lowest in-stock merchant listing per product.
  // Section 18, item 31 — with shared reads the merchant rows are
  // the builder's (no `in_stock` filter on the query); the filter
  // happens here in JS, on the same price-ascending order, so
  // first-wins per product is still the lowest in-stock listing.
  let merchantRows: MerchantProductRow[] | null = null;
  if (shared) {
    merchantRows = shared.merchantRows.filter(
      (r) => r.in_stock === true && ids.includes(r.product_id)
    );
  } else {
    const { data: merchantData, error: merchantError } = await supabase
      .from('merchant_products')
      .select('product_id, merchant_id, price, availability, url, in_stock, currency_id, updated_at')
      .in('product_id', ids)
      .is('deleted_at', null)
      .eq('in_stock', true)
      .order('price', { ascending: true });
    if (merchantError || !merchantData) {
      logger.warn('refreshTrackedPrices: merchant_products query failed', {
        error: merchantError?.message,
      });
      logApiError(
        new Error(`merchant_products query failed: ${merchantError?.message ?? 'no rows returned'}`),
        {
          route: 'price-refresh',
          status: 500,
          context: { phase: 'load-merchant-rows' },
        },
      );
      result.failed = ids.length;
      // P1-8: no merchant rows were read, so no price was refreshed.
      result.loadFailed = true;
      result.loadError =
        result.loadError ??
        `merchant_products: ${merchantError?.message ?? 'no rows returned'}`;
      return result;
    }
    merchantRows = merchantData as MerchantProductRow[];
  }

  // FINAL 100% (F-P1-34) — per-merchant history. The rows arrive
  // price-ascending (the query orders by price), so the first row
  // per product used to be the only one recorded — the lowest
  // in-stock listing. Every other merchant never got a history
  // row (Best Buy never appeared in any product's history), so
  // per-merchant trends, coverage, and reliability were
  // uncomputable. Now every in-stock merchant row per product is
  // recorded on change, each against its own retailer; the
  // cheapest listing is still the one the product page shows
  // (that read is unchanged — services/products.ts), but the
  // history no longer pretends the other merchants do not exist.
  const rowsByProduct = new Map<string, MerchantProductRow[]>();
  for (const row of merchantRows) {
    const rows = rowsByProduct.get(row.product_id) ?? [];
    rows.push(row);
    rowsByProduct.set(row.product_id, rows);
  }

  // Merchant slug -> retailer id, via the shared slug.
  const merchantIds = Array.from(new Set(merchantRows.map((r) => r.merchant_id)));
  const merchantSlugById = new Map<string, string>();
  if (merchantIds.length > 0) {
    const { data: merchants } = await supabase
      .from('merchants')
      .select('id, slug')
      .in('id', merchantIds);
    for (const m of (merchants ?? []) as Array<{ id: string; slug: string }>) {
      merchantSlugById.set(m.id, m.slug);
    }
  }
  const slugs = Array.from(new Set(Array.from(merchantSlugById.values())));
  const retailerIdBySlug = new Map<string, string>();
  if (slugs.length > 0) {
    const { data: retailers } = await supabase
      .from('retailers')
      .select('id, slug')
      .in('slug', slugs);
    for (const r of (retailers ?? []) as Array<{ id: string; slug: string }>) {
      retailerIdBySlug.set(r.slug, r.id);
    }
  }

  // Latest price_history row per product (newest first, first wins).
  // P1-8: a failed history read must NOT be treated as "no history"
  // — with an empty latest map every product would look changed and
  // the run would insert duplicate rows. Fail the step instead.
  // Section 18, item 31 — with shared reads the history rows are
  // the builder's (same query shape, same newest-first order);
  // filtering to this step's ids keeps first-wins identical.
  let historyRows: PriceHistorySharedRow[] | null = null;
  if (shared) {
    historyRows = shared.historyRows.filter((r) => ids.includes(r.product_id));
  } else {
    const { data: historyData, error: historyError } = await supabase
      .from('price_history')
      .select('product_id, retailer_id, price, availability, recorded_at')
      .in('product_id', ids)
      .order('recorded_at', { ascending: false })
      .limit(1000);
    if (historyError) {
      logger.warn('refreshTrackedPrices: price_history query failed', {
        error: historyError.message,
      });
      logApiError(new Error(`price_history query failed: ${historyError.message}`), {
        route: 'price-refresh',
        status: 500,
        context: { phase: 'load-history' },
      });
      result.loadFailed = true;
      result.loadError =
        result.loadError ?? `price_history: ${historyError.message}`;
      return result;
    }
    historyRows = (historyData ?? []) as PriceHistorySharedRow[];
  }
  const latestByKey = new Map<string, { price: number; availability: string }>();
  for (const row of historyRows) {
    const key = `${row.product_id}:${row.retailer_id}`;
    if (!latestByKey.has(key)) {
      latestByKey.set(key, { price: parseFloat(String(row.price)), availability: row.availability });
    }
  }

  // Section 20, §12 #41 — resolve each listing's currency_id to
  // its code. A failed currencies read is NOT a step failure:
  // the map stays empty and every row defaults explicitly to
  // 'USD' below (the old behaviour, now stated rather than
  // silent). A NULL currency_id on the row means the same thing
  // — the seed never recorded one.
  const currencyCodeById = new Map<string, string>();
  try {
    const { data: currencyRows, error: currencyError } = await supabase
      .from('currencies')
      .select('id, code');
    if (!currencyError) {
      for (const c of (currencyRows ?? []) as Array<{ id: string; code: string }>) {
        currencyCodeById.set(c.id, c.code.trim().toUpperCase());
      }
    }
  } catch {
    // Currencies unreadable — every row falls back to 'USD'.
  }

  for (const productId of ids) {
    try {
      const rows = rowsByProduct.get(productId) ?? [];
      if (rows.length === 0) {
        result.skippedNoPrice++;
        continue;
      }
      // FINAL 100% (F-P1-34) — one history row per merchant, not
      // one per product. Each in-stock listing is compared against
      // ITS retailer's latest point and recorded when it changed,
      // so Best Buy (or any non-cheapest merchant) finally gets a
      // history row. `touched` tracks whether any listing was
      // inserted or found unchanged, so the re-check below is
      // recorded once per product — not once per merchant.
      let touched = false;
      let insertedForProduct = false;
      for (const row of rows) {
        if (row.price === null || row.price === undefined) {
          result.skippedNoPrice++;
          continue;
        }
        const price = parseFloat(String(row.price));
        if (!Number.isFinite(price)) {
          result.skippedNoPrice++;
          continue;
        }
        const merchantSlug = merchantSlugById.get(row.merchant_id);
        const retailerId = merchantSlug ? retailerIdBySlug.get(merchantSlug) : undefined;
        if (!retailerId) {
          result.skippedNoRetailer++;
          continue;
        }
        const availability = row.availability ?? (row.in_stock ? 'in_stock' : 'out_of_stock');
        const latest = latestByKey.get(`${productId}:${retailerId}`);
        if (latest && latest.price === price && latest.availability === availability) {
          result.unchanged++;
          touched = true;
          continue;
        }
        // Section 20, §12 #41 — the row's own currency, resolved
        // from its currency_id. Sections 21–25, Stage D (item 4) —
        // the resolution now goes through the shared helper, and a
        // NULL / unresolvable id is COUNTED as assumed-USD
        // (`currencyAssumedUsd`) instead of only commented. A
        // non-USD listing is never silently recorded as USD when
        // its currency IS known, and no FX conversion is ever
        // applied (see services/refresh-currency.ts).
        const resolvedCurrency = resolveListingCurrency(row.currency_id, currencyCodeById);
        const currency = resolvedCurrency.code;
        if (resolvedCurrency.assumedUsd) result.currencyAssumedUsd += 1;
        else if (currency !== 'USD' && !result.nonUsdCurrencies.includes(currency)) {
          result.nonUsdCurrencies.push(currency);
        }
        // Section 20, §12 #42/#44 — assess the changed price
        // against this retailer’s recorded history BEFORE
        // inserting. The spike / fake-sale / inflation detectors
        // used to be display-only; a flagged change is now stored
        // flagged (migration 057 `suspicious_change`), not silently
        // inserted as a normal price point.
        const nowIso = new Date().toISOString();
        const priorPoints: PriceHistoryPoint[] = historyRows
          .filter((r) => r.product_id === productId && r.retailer_id === retailerId)
          .map((r) => ({ price: parseFloat(String(r.price)), recordedAt: r.recorded_at }))
          .filter((p) => Number.isFinite(p.price));
        const assessment = assessPriceChange(priorPoints, price, nowIso);
        if (assessment.suspicious) {
          // Final 100% — F-P2-15: count the flag for the run
          // notification (see PriceRefreshResult.suspiciousPriceChanges).
          // The flag itself is stored on the history row below.
          result.suspiciousPriceChanges += 1;
          logger.warn('refreshTrackedPrices: suspicious price change flagged', {
            productId,
            reasons: assessment.reasons,
          });
        }
        // Source is deliberately NULL here (migration 057): this
        // row re-records a stored merchant price whose origin is
        // not tracked — claiming 'seed' or 'manual-intake' for it
        // would invent provenance.
        // Sections 21–25, Stage D (R3) — `observed_at` is the
        // merchant row's last write time (the last time this price
        // value was observed by whatever wrote it), NEVER "now":
        // re-reading a stored price does not observe it again.
        // When even that is unknown the value is NULL (unknown),
        // not now — `insertPriceHistoryRow` preserves an explicit
        // null instead of defaulting it to recorded_at.
        const observedAt =
          typeof row.updated_at === 'string' && row.updated_at.trim()
            ? row.updated_at
            : null;
        // FINAL 100% (F-P1-30) — the assumed-USD flag is persisted
        // on the history row itself (not just counted in the run
        // result), so a later reader can tell observed USD from
        // assumed USD. Only an assumed currency is flagged; a
        // genuinely observed currency carries no flag. FINAL 100%
        // (F-P1-15) — no `verified` flag is passed here: a re-read
        // row re-records a stored price, it is not a validated
        // provider response, so it must never carry the verified
        // flag (absence = not verified).
        const insertResult = await insertPriceHistoryRow(supabase, {
          product_id: productId,
          retailer_id: retailerId,
          price,
          currency,
          availability,
          url: row.url ?? null,
          recorded_at: nowIso,
          source: null,
          observed_at: observedAt,
          suspicious_change: assessment.suspicious,
          ...(resolvedCurrency.assumedUsd ? { currencyAssumed: true } : {}),
        });
        if (insertResult.error) {
          logger.warn('refreshTrackedPrices: insert failed', { productId, error: insertResult.error.message });
          logApiError(new Error(`price_history insert failed: ${insertResult.error.message}`), {
            route: 'price-refresh',
            status: 500,
            context: { productId, phase: 'insert-price-history' },
          });
          result.failed++;
          try {
            await markProductRefreshFailed(supabase, productId, {
              reason: `price_history insert failed: ${insertResult.error.message}`,
            });
          } catch {
            // Freshness bookkeeping must never fail the product.
          }
        } else {
          result.inserted++;
          touched = true;
          insertedForProduct = true;
          if (insertResult.currencyAssumedPersisted) {
            result.currencyAssumedPersisted = (result.currencyAssumedPersisted ?? 0) + 1;
          }
        }
      }
      if (insertedForProduct) {
        // Section 19, Phase 8 (§12 #14) — a new price point
        // changes the inputs the AI summary / prediction / comparison
        // were computed from, so their cached entries (in-memory
        // AND the stored ai_summaries / ai_predictions rows) are
        // invalidated for this product. The next AI read recomputes
        // from the fresh price. Once per product, not once per
        // merchant row. Bookkeeping must never fail the product, so
        // a throw here is swallowed — but a REPORTED invalidation
        // failure (the stored rows could not be deleted) is counted
        // on the run result (Cycle 3, M-70): the price is recorded
        // but the AI cache is stale, and the next run will not
        // retry it, so the partial state must be visible.
        try {
          const invalidation = await invalidateAiForProduct(supabase, productId);
          if (invalidation.errors.length > 0) {
            result.aiInvalidationFailures += 1;
            logger.warn('refreshTrackedPrices: AI-cache invalidation failed', {
              productId,
              errors: invalidation.errors,
            });
          }
        } catch {
          // Invalidation is best-effort; the refresh already succeeded.
          result.aiInvalidationFailures += 1;
          logger.warn('refreshTrackedPrices: AI-cache invalidation threw', {
            productId,
          });
        }
      }
      if (touched) {
        // Section 20, §12 #43 / P1-10 — the recorded price was
        // re-read from the database in this run, NOT live-checked.
        // The re-check is recorded (a failed status clears) but
        // data_freshness / next_refresh_at deliberately do NOT
        // move — a DB re-read is not a live check.
        try {
          await markProductRechecked(supabase, productId);
        } catch {
          // Freshness bookkeeping must never fail the product.
        }
      }
    } catch (err) {
      logger.warn('refreshTrackedPrices: product failed', { productId, error: String(err) });
      logApiError(err, {
        route: 'price-refresh',
        status: 500,
        context: { productId, phase: 'refresh-product' },
      });
      result.failed++;
      // Section 18, item 47: the outer catch previously counted the
      // failure but never marked the product failed — so the reason
      // was lost entirely. Mark it like every other failure site.
      try {
        await markProductRefreshFailed(supabase, productId, {
          reason: `refreshTrackedPrices failed: ${String(err)}`,
        });
      } catch {
        // Freshness bookkeeping must never fail the product.
      }
    }
  }

  return result;
}
