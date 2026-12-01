/**
 * Section 17, Stage C item 14 — price-verification status.
 *
 * Pure helpers + constants for the columns migration 045 adds
 * (`products.price_verification_status` / `price_verified_at`,
 * `merchant_products.price_verification_status` / `price_source` /
 * `price_verified_at`). No DB access, no network — the API routes
 * and services import these, so the rules are stated once.
 *
 * The rule, in one line: a price is only ever called verified when
 * a real fetch checked it. Manual-intake prices are 'unverified'
 * by definition, and the UI must never call them "live" — the
 * label helpers below never emit the word "live" for a price.
 */

import { INTAKE_SOURCE, EBAY_INTAKE_SOURCE } from '@/lib/intake-sources';
import { STALE_PRICE_DAYS, getPriceAgeDays } from '@/lib/price-freshness';
import type { AnySupabaseClient } from '@/lib/supabase/types';
import { logger } from '@/lib/config/logger';
import {
  assessVerificationReadiness,
  type VerificationGateInput,
} from '@/lib/verification/verification-gate';

/** Migration 045 CHECK values for products.status. */
export const PRODUCT_STATUSES = ['pending', 'published', 'rejected'] as const;
export type ProductStatus = (typeof PRODUCT_STATUSES)[number];

/** The only status public surfaces may show. */
export const PUBLISHED_PRODUCT_STATUS: ProductStatus = 'published';

/** Migration 045 CHECK values for price_verification_status. */
export const PRICE_VERIFICATION_STATUSES = ['unverified', 'verified', 'stale'] as const;
export type PriceVerificationStatus = (typeof PRICE_VERIFICATION_STATUSES)[number];

/** Migration 045 CHECK values for merchant_products.price_source. */
export const PRICE_SOURCES = ['manual-intake', 'ebay-browse-api', 'merchant-feed'] as const;
export type PriceSource = (typeof PRICE_SOURCES)[number];

/** A status value read back from a row that predates migration 045
 *  (or a row whose column is null) is 'unverified', never null —
 *  callers must not invent a verification that never happened. */
export function normalizePriceVerificationStatus(
  value: unknown
): PriceVerificationStatus {
  return value === 'verified' || value === 'stale' || value === 'unverified'
    ? value
    : 'unverified';
}

/**
 * Phase 4 (Audit 2, item 5) — a price SOURCE read back from a row
 * is one of the three DB-legal values, or UNKNOWN (undefined).
 * The old read-side code defaulted ANY other value — NULL, a typo,
 * or a NEW enum value written after an extension — to
 * 'manual-intake', i.e. it asserted "manually entered, not checked
 * live" for a price that might be a genuinely API-verified Best Buy
 * price. An unknown source must display as unknown ('not recorded'
 * in admin UI), never as a fabricated provenance. Unlike the status
 * above, there is no safe default here: 'manual-intake' is a
 * positive claim about how the price arrived, so absence is the
 * only honest answer.
 */
export function normalizePriceSource(value: unknown): PriceSource | undefined {
  return value === 'manual-intake' || value === 'ebay-browse-api' || value === 'merchant-feed'
    ? value
    : undefined;
}

/** Same fail-open read for the publish gate: a row that predates
 *  migration 045 was already public, so it reads as 'published'. */
export function normalizeProductStatus(value: unknown): ProductStatus {
  return value === 'pending' || value === 'published' || value === 'rejected'
    ? value
    : 'published';
}

/**
 * Verification facts for a price entering the catalog at intake
 * time, by provenance. PURE MAPPING ONLY — since Phase 5 WS1
 * (C1) the intake approve route NO LONGER calls this to stamp
 * rows: approve inserts UNVERIFIED and only the 9-point gate
 * (`markProductVerified`, run on the live rows after insert, for
 * an eligible signed preview binding) may confer 'verified'.
 * This function is retained for the pure mapping + the existing
 * unit tests that pin it; do NOT re-wire it into any write path.
 * The intake route stamps exactly these values on BOTH the products rollup and the merchant_products
 * row it inserts:
 *  - 'manual-intake': typed in by an admin, never fetched —
 *    'unverified', no verified_at. The UI renders this as
 *    "Unverified price — manually entered, not checked live".
 *  - 'ebay-browse-api': fetched from the eBay Browse API at
 *    PREVIEW time — 'verified' with verified_at = the preview
 *    fetch time (Sections 21–25, Stage D, R2: stamping the
 *    approve time used to claim the price was checked at approve
 *    time, when the check happened at preview). When the preview
 *    time was not carried into the approve call, the row is
 *    'unverified' with verified_at null — a verified stamp with
 *    no check date is a dateless claim that only ages out on a
 *    later refresh (Phase 4 security fix C1: never 'verified'
 *    without a timestamp).
 * Any other source is rejected by the caller (the intake route
 * already rejects unknown sources); this function throws so a
 * new source cannot silently slip in as verified.
 */
export function priceVerificationForIntakeSource(
  source: typeof INTAKE_SOURCE | typeof EBAY_INTAKE_SOURCE,
  verifiedAt: string | null
): {
  priceVerificationStatus: PriceVerificationStatus;
  priceSource: PriceSource;
  priceVerifiedAt: string | null;
} {
  if (source === EBAY_INTAKE_SOURCE) {
    // Phase 4 (security, C1): no check date, no verified stamp.
    // A null verifiedAt means the preview time was not carried
    // into the approve call — the price was never shown to be
    // checked, so it must read 'unverified' until a real refresh
    // verifies it.
    if (verifiedAt === null) {
      return {
        priceVerificationStatus: 'unverified',
        priceSource: 'ebay-browse-api',
        priceVerifiedAt: null,
      };
    }
    return {
      priceVerificationStatus: 'verified',
      priceSource: 'ebay-browse-api',
      priceVerifiedAt: verifiedAt,
    };
  }
  if (source === INTAKE_SOURCE) {
    return {
      priceVerificationStatus: 'unverified',
      priceSource: 'manual-intake',
      priceVerifiedAt: null,
    };
  }
  throw new Error(`Unknown intake source "${source}" — cannot assign a verification status`);
}

/**
 * The honest one-line label for a shown price, plus a tone for
 * styling ('ok' | 'warn' | 'muted') and a short form for cards.
 * `verifiedAtLabel` is a pre-formatted date string (e.g. "12 Nov
 * 2026") or null. Never claims "live": the strongest true claim
 * is "Verified — checked <date>".
 */
export function priceVerificationLabel(
  status: PriceVerificationStatus,
  verifiedAtLabel: string | null
): { text: string; shortText: string; tone: 'ok' | 'warn' | 'muted' } {
  if (status === 'verified') {
    return {
      text: verifiedAtLabel
        ? `Verified price — checked ${verifiedAtLabel}`
        : 'Verified price',
      shortText: 'Verified price',
      tone: 'ok',
    };
  }
  if (status === 'stale') {
    return {
      text: verifiedAtLabel
        ? `Price check is stale — last verified ${verifiedAtLabel}`
        : 'Price check is stale — not verified recently',
      shortText: 'Price check stale',
      tone: 'warn',
    };
  }
  return {
    text: 'Unverified price — manually entered, not checked live',
    shortText: 'Unverified price',
    tone: 'muted',
  };
}

// ---------------------------------------------------------------------------
// Section 20, §12 #68 — verified → stale transition.
//
// The 'stale' value existed in the enum but nothing ever wrote it
// (audit §1 #9): a price verified in November would read
// "Verified" forever. The refresh chain now flips it: a row whose
// status is 'verified' and whose price_verified_at is older than
// STALE_PRICE_DAYS becomes 'stale' — on BOTH the products rollup
// and the merchant_products rows, so the two never disagree.
//
// Fail-safe: migration 045 (the columns) is unapplied live, so the
// update answers 42703 / PGRST205 — that returns
// `{ columnsMissing: true }`, never a throw, and the refresh chain
// carries on. Any other error is reported in `error` and also
// never throws: staleness bookkeeping must never fail a refresh.
// ---------------------------------------------------------------------------

/** Pure predicate: should this verified price flip to 'stale'? */
export function shouldFlipVerifiedToStale(
  status: PriceVerificationStatus | string | null | undefined,
  verifiedAt: string | null | undefined,
  now: Date = new Date()
): boolean {
  if (status !== 'verified') return false;
  const age = getPriceAgeDays(verifiedAt, now);
  // FINAL 100% (F-P1-01): a "verified" stamp with NO check date
  // is verified forever unless it lapses here. A null age means
  // the currency of the check cannot be proven — the stamp is
  // not fresh, so it flips. (The old code returned false for a
  // null age, and the SQL below could never match a NULL
  // verified_at either, so a dateless verified stamp survived
  // every refresh.)
  return age === null || age > STALE_PRICE_DAYS;
}

// ---------------------------------------------------------------------------
// FINAL 100% (F-P0-02 + F-P0-03) — products rollup re-verification.
//
// The most load-bearing gap in the audit: `ebay-refresh` had zero
// `.update()` calls on `products`, so the 'verified' stamp landed
// on `merchant_products` only — even after the eBay unblock, no
// refresh could make a PRODUCT verified, because every public
// surface reads the products rollup. `markProductRefreshed`
// (services/freshness.ts) moves only refresh_status /
// data_freshness / next_refresh_at — never the verification
// columns — and that stays true: a re-read is not a verification.
//
// Call this ONLY after a real provider response was validated and
// saved (the eBay Browse leg, the pipeline `price.refresh`
// processor via services/pipeline-refresh.ts). NEVER call it from
// a re-read path, and NEVER stamp without evidence: `verifiedAt`
// must be the ISO time of the real check, and a missing or
// unparseable time is refused (the stamp is not written at all),
// never replaced with "now".
//
// Fail-safe: migration 045 (the columns) is unapplied live, so
// the update answers 42703 — that returns `{ columnsMissing:
// true }`, never a throw, and the caller carries on. Any other
// error is reported in `error` and also never throws.
// ---------------------------------------------------------------------------

export interface LiveVerificationEvidence {
  /** Which live source checked the price. Never 'manual-intake'. */
  source: PriceSource;
  /** ISO time of the real provider check. Required, must parse. */
  verifiedAt: string;
}

export interface MarkProductVerifiedResult {
  /** True when the products row now carries the verified stamp. */
  updated: boolean;
  /** True when the 045 columns do not exist yet (42703). */
  columnsMissing: boolean;
  error?: string;
}

// ---------------------------------------------------------------------------
// Phase 3 — the 9-point verification gate ON the write path.
//
// `markProductVerified` used to stamp on two facts alone: a
// parseable time and a non-manual source. A product could be
// stamped verified with a wrong-host URL, a malformed SKU, an
// assumed currency or a price nobody observed recently. The gate
// (lib/verification/verification-gate.ts, Phase 2) now runs inside
// the write path: the loader below assembles the gate input from
// the live rows — the product row (identity, GTIN, image), the
// LATEST merchant listing (URL, SKU, price, currency, observation
// time) and its retailer slug — and the stamp is written only when
// every required leg passes.
//
// Fail-closed, in order:
//  - no product row → refuse (a stamp for a missing product is
//    meaningless);
//  - no merchant listing row → refuse (no genuine listing to
//    verify against);
//  - any required leg failing → refuse, naming the missing legs;
//  - a gate READ failing on a missing column/table (045/055
//    unapplied) → columnsMissing, exactly like the stamp itself;
//  - any other read failure → refuse with the read error, never
//    a stamp.
// The gate reads use only select/eq/is + await (no order/limit/
// maybeSingle), so the existing test fakes keep working.
// ---------------------------------------------------------------------------

interface GateLoadResult {
  ready: boolean;
  missingLegs: string[];
  columnsMissing: boolean;
  error?: string;
  /** merchant_id of the listing the gate validated (H5) — the row the stamp re-stamps. */
  listingMerchantId?: string | null;
}

type GateRow = Record<string, unknown>;

/** Parse a timestamp to ms, or null when it is not a parseable time. */
function observedMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

async function loadGateInput(
  supabase: AnySupabaseClient,
  productId: string,
  evidence: LiveVerificationEvidence
): Promise<
  | {
      ok: true;
      input: VerificationGateInput;
      /** merchant_id of the listing the gate validated — the row the stamp re-stamps (H5). */
      listingMerchantId: string | null;
    }
  | { ok: false; columnsMissing: boolean; error: string }
> {
  const fail = (error: string) => ({ ok: false as const, columnsMissing: false, error });
  const missing = () => ({ ok: false as const, columnsMissing: true, error: '' });

  // Product row — identity, GTIN, image.
  const { data: productRows, error: productError } = (await supabase
    .from('products')
    .select('id, name, brand, gtin, image_url')
    .eq('id', productId)) as unknown as {
    data: GateRow[] | null;
    error: { code?: string; message: string } | null;
  };
  if (productError) {
    if (isMissingColumnOrTableError(productError)) return missing();
    return fail(`Verification gate read failed (products): ${productError.message}`);
  }
  const product = (productRows ?? [])[0];
  if (!product) {
    return fail('Verification gate: product not found — refusing to stamp.');
  }

  // Model number — best-effort only: the column exists only after
  // migration 055, and a 42703 here must never fail the gate (the
  // model leg is a warning, not a blocker). Any failure reads as
  // "no model number recorded".
  let modelNumber: string | null = null;
  try {
    const { data: modelRows } = (await supabase
      .from('products')
      .select('model_number')
      .eq('id', productId)) as unknown as {
      data: GateRow[] | null;
      error: { code?: string; message: string } | null;
    };
    const raw = (modelRows ?? [])[0]?.model_number;
    modelNumber = typeof raw === 'string' && raw.trim() !== '' ? raw : null;
  } catch {
    modelNumber = null;
  }

  // Latest merchant listing — the listing the stamp verifies.
  // All rows for the product are read and the freshest is picked
  // in code (a product has one row per merchant; no order/limit
  // needed, which keeps the test fakes working). Soft-deleted
  // rows are filtered in code with a loose null check: a row
  // with no deleted_at field at all (the DB default is null)
  // counts as not-deleted, so a listing written without the
  // field is never silently invisible to the gate.
  const { data: listingRows, error: listingError } = (await supabase
    .from('merchant_products')
    .select(
      'merchant_id, merchant_sku, price, currency_id, url, updated_at, last_synced_at, price_source, deleted_at'
    )
    .eq('product_id', productId)) as unknown as {
    data: GateRow[] | null;
    error: { code?: string; message: string } | null;
  };
  if (listingError) {
    if (isMissingColumnOrTableError(listingError)) return missing();
    return fail(`Verification gate read failed (merchant_products): ${listingError.message}`);
  }
  const listings = ((listingRows ?? []).filter((row) => row.deleted_at == null)).slice();
  listings.sort((a, b) => {
    // Phase 4 (security, H1): recency is the last FETCH, not the
    // last write — last_synced_at first, updated_at only as a
    // tie-break for rows that predate the sync column.
    const ta =
      observedMs(a.last_synced_at) ?? observedMs(a.updated_at) ?? 0;
    const tb =
      observedMs(b.last_synced_at) ?? observedMs(b.updated_at) ?? 0;
    return tb - ta;
  });
  const listing = listings[0];
  if (!listing) {
    return fail('Verification gate: no merchant listing row — refusing to stamp.');
  }

  // Phase 4 (security, H2): the gate reads the listing row's OWN
  // price_source — it never trusts the caller-asserted evidence
  // source. A null/unknown source, or a source that disagrees
  // with the caller's evidence, refuses the stamp: a manually
  // typed price must never pass as a merchant-feed price.
  const rowSource =
    typeof listing.price_source === 'string' ? listing.price_source : null;
  if (rowSource === null || !PRICE_SOURCES.includes(rowSource as PriceSource)) {
    return fail(
      'Verification gate: merchant listing has no recorded price source — refusing to stamp.'
    );
  }
  if (rowSource !== evidence.source) {
    return fail(
      `Verification gate: listing price source (${rowSource}) disagrees with the refresh source (${evidence.source}) — refusing to stamp.`
    );
  }

  // Retailer slug + currency code for the listing.
  const { data: merchantRows, error: merchantError } = (await supabase
    .from('merchants')
    .select('slug')
    .eq('id', listing.merchant_id)) as unknown as {
    data: GateRow[] | null;
    error: { code?: string; message: string } | null;
  };
  if (merchantError) {
    if (isMissingColumnOrTableError(merchantError)) return missing();
    return fail(`Verification gate read failed (merchants): ${merchantError.message}`);
  }
  const retailerSlug =
    typeof (merchantRows ?? [])[0]?.slug === 'string'
      ? String((merchantRows ?? [])[0]?.slug)
      : null;

  let currency: string | null = null;
  if (listing.currency_id) {
    const { data: currencyRows, error: currencyError } = (await supabase
      .from('currencies')
      .select('code')
      .eq('id', listing.currency_id)) as unknown as {
      data: GateRow[] | null;
      error: { code?: string; message: string } | null;
    };
    if (currencyError) {
      if (isMissingColumnOrTableError(currencyError)) return missing();
      return fail(`Verification gate read failed (currencies): ${currencyError.message}`);
    }
    const raw = (currencyRows ?? [])[0]?.code;
    currency = typeof raw === 'string' && raw.trim() !== '' ? raw : null;
  }

  const price =
    typeof listing.price === 'number'
      ? listing.price
      : Number.parseFloat(String(listing.price ?? ''));
  const input: VerificationGateInput = {
    name: typeof product.name === 'string' ? product.name : null,
    brand: typeof product.brand === 'string' ? product.brand : null,
    modelNumber,
    gtin: typeof product.gtin === 'string' ? product.gtin : null,
    // Phase 4 (security, H2): the source is the listing row's
    // own recorded price_source, cross-checked against the
    // caller's evidence above — never the caller-asserted value.
    source: rowSource as PriceSource,
    retailerSlug,
    url: typeof listing.url === 'string' ? listing.url : null,
    sku: typeof listing.merchant_sku === 'string' ? listing.merchant_sku : null,
    price: Number.isFinite(price) ? price : null,
    // Phase 4 (security, H1): the observation time is the last
    // FETCH (last_synced_at), never the last write. updated_at is
    // rewritten by a DB trigger on ANY update (migration 005), so
    // reading it as an observation let a row touch re-stamp a
    // 30-day-old price as verified. last_synced_at is set only by
    // real fetch legs (eBay refresh, G2 writer). A null sync time
    // means the price was never observed — the current-price leg
    // then refuses, correctly.
    priceObservedAt:
      typeof listing.last_synced_at === 'string' ? listing.last_synced_at : null,
    currency,
    verifiedAt: evidence.verifiedAt,
    imageUrl: typeof product.image_url === 'string' ? product.image_url : null,
  };
  return {
    ok: true,
    input,
    listingMerchantId:
      typeof listing.merchant_id === 'string' ? listing.merchant_id : null,
  };
}

async function assessVerificationGate(
  supabase: AnySupabaseClient,
  productId: string,
  evidence: LiveVerificationEvidence
): Promise<GateLoadResult> {
  const loaded = await loadGateInput(supabase, productId, evidence);
  if (!loaded.ok) {
    if (loaded.columnsMissing) return { ready: false, missingLegs: [], columnsMissing: true };
    return { ready: false, missingLegs: [], columnsMissing: false, error: loaded.error };
  }
  const result = assessVerificationReadiness(loaded.input);
  return {
    ready: result.ready,
    missingLegs: result.missingLegs,
    columnsMissing: false,
    listingMerchantId: loaded.listingMerchantId,
  };
}

export async function markProductVerified(
  supabase: AnySupabaseClient,
  productId: string,
  evidence: LiveVerificationEvidence
): Promise<MarkProductVerifiedResult> {
  const checkedAt = new Date(evidence.verifiedAt).getTime();
  if (!Number.isFinite(checkedAt)) {
    return {
      updated: false,
      columnsMissing: false,
      error: 'Refusing to stamp verified: the check time is missing or not a valid date.',
    };
  }
  if (evidence.source === 'manual-intake') {
    return {
      updated: false,
      columnsMissing: false,
      error: 'Refusing to stamp verified: manual-intake is never a verification.',
    };
  }
  // Phase 3 — the 9-point gate runs on the write path: no stamp
  // unless every required leg passes. A refused stamp is reported
  // in `error` (naming the missing legs) and never throws — the
  // callers treat it as best-effort bookkeeping, exactly like a
  // columnsMissing result.
  const gate = await assessVerificationGate(supabase, productId, evidence);
  if (gate.columnsMissing) {
    return { updated: false, columnsMissing: true };
  }
  if (!gate.ready) {
    const reason = gate.error ?? `Verification gate not ready: ${gate.missingLegs.join(', ')}`;
    logger.warn('markProductVerified: verification gate not ready, refusing stamp', {
      productId,
      missingLegs: gate.missingLegs,
    });
    return { updated: false, columnsMissing: false, error: reason };
  }
  try {
    const { error } = await supabase
      .from('products')
      .update({
        price_verification_status: 'verified',
        price_verified_at: new Date(checkedAt).toISOString(),
      })
      .eq('id', productId);
    if (error) {
      if (isMissingColumnOrTableError(error)) {
        return { updated: false, columnsMissing: true };
      }
      logger.warn('markProductVerified: products update failed', {
        productId,
        error: error.message,
      });
      return { updated: false, columnsMissing: false, error: error.message };
    }
    // Phase 4 (security, H5) — the gate passed, so the LISTING
    // row it validated is re-stamped too. The public read path
    // surfaces the row's status (services/commerce.ts), so the
    // row and the rollup must agree: only this function confers
    // 'verified' on either. Best-effort: a failed row re-stamp
    // is logged and never un-does the rollup stamp (the next
    // refresh re-runs the gate and re-stamps the row).
    if (gate.listingMerchantId) {
      const { error: rowError } = await supabase
        .from('merchant_products')
        .update({
          price_verification_status: 'verified',
          price_verified_at: new Date(checkedAt).toISOString(),
        })
        .eq('product_id', productId)
        .eq('merchant_id', gate.listingMerchantId);
      if (rowError) {
        logger.warn('markProductVerified: merchant row re-stamp failed', {
          productId,
          merchantId: gate.listingMerchantId,
          error: rowError.message,
        });
      }
    }
    return { updated: true, columnsMissing: false };
  } catch (err) {
    logger.warn('markProductVerified: unexpected error', {
      productId,
      error: String(err),
    });
    return { updated: false, columnsMissing: false, error: String(err) };
  }
}

export interface FlipStaleVerificationResult {
  flippedProducts: number;
  flippedMerchantRows: number;
  /** True when the 045 columns do not exist yet (42703/PGRST205). */
  columnsMissing: boolean;
  error?: string;
}

/** True when the error means "this column/table does not exist (yet)". */
function isMissingColumnOrTableError(error: { code?: string } | null): boolean {
  if (!error) return false;
  return error.code === '42703' || error.code === '42P01' || error.code === 'PGRST205';
}

/**
 * Flip every verified price older than STALE_PRICE_DAYS to 'stale'.
 * Best-effort and never throwing — callers (the refresh chain)
 * await it inline. Returns the counts flipped, or
 * `columnsMissing: true` while migration 045 is unapplied.
 */
export async function flipStaleVerificationStatuses(
  supabase: AnySupabaseClient,
  now: Date = new Date()
): Promise<FlipStaleVerificationResult> {
  const cutoff = new Date(now.getTime() - STALE_PRICE_DAYS * 86_400_000).toISOString();
  const result: FlipStaleVerificationResult = {
    flippedProducts: 0,
    flippedMerchantRows: 0,
    columnsMissing: false,
  };
  try {
    const { data: products, error: productsError } = await supabase
      .from('products')
      .update({ price_verification_status: 'stale' })
      .eq('price_verification_status', 'verified')
      .lt('price_verified_at', cutoff)
      .select('id');
    if (productsError) {
      if (isMissingColumnOrTableError(productsError)) {
        return { ...result, columnsMissing: true };
      }
      logger.warn('flipStaleVerificationStatuses: products update failed', {
        error: productsError.message,
      });
      return { ...result, error: productsError.message };
    }
    result.flippedProducts = (products ?? []).length;

    // FINAL 100% (F-P1-01): a verified row with NO check date
    // never matched the `.lt(cutoff)` above (NULL never matches a
    // comparison), so a dateless stamp was verified forever. Flip
    // those rows too — a stamp whose check cannot be dated cannot
    // be shown as current.
    const { data: datelessProducts, error: datelessError } = await supabase
      .from('products')
      .update({ price_verification_status: 'stale' })
      .eq('price_verification_status', 'verified')
      .is('price_verified_at', null)
      .select('id');
    if (datelessError) {
      if (isMissingColumnOrTableError(datelessError)) {
        return { ...result, columnsMissing: true };
      }
      logger.warn('flipStaleVerificationStatuses: dateless products update failed', {
        error: datelessError.message,
      });
      return { ...result, error: datelessError.message };
    }
    result.flippedProducts += (datelessProducts ?? []).length;

    const { data: merchantRows, error: merchantError } = await supabase
      .from('merchant_products')
      .update({ price_verification_status: 'stale' })
      .eq('price_verification_status', 'verified')
      .lt('price_verified_at', cutoff)
      .is('deleted_at', null)
      .select('id');
    if (merchantError) {
      if (isMissingColumnOrTableError(merchantError)) {
        return { ...result, columnsMissing: true };
      }
      logger.warn('flipStaleVerificationStatuses: merchant_products update failed', {
        error: merchantError.message,
      });
      return { ...result, error: merchantError.message };
    }
    result.flippedMerchantRows = (merchantRows ?? []).length;
    const { data: datelessMerchantRows, error: datelessMerchantError } = await supabase
      .from('merchant_products')
      .update({ price_verification_status: 'stale' })
      .eq('price_verification_status', 'verified')
      .is('price_verified_at', null)
      .is('deleted_at', null)
      .select('id');
    if (datelessMerchantError) {
      if (isMissingColumnOrTableError(datelessMerchantError)) {
        return { ...result, columnsMissing: true };
      }
      logger.warn('flipStaleVerificationStatuses: dateless merchant_products update failed', {
        error: datelessMerchantError.message,
      });
      return { ...result, error: datelessMerchantError.message };
    }
    result.flippedMerchantRows += (datelessMerchantRows ?? []).length;
    return result;
  } catch (err) {
    logger.warn('flipStaleVerificationStatuses: unexpected error', {
      error: String(err),
    });
    return { ...result, error: String(err) };
  }
}
