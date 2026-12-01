/**
 * Phase 2 — Best Buy API terms helpers (cache + link expiry).
 *
 * Pure functions, no DB, no network.
 *
 * The terms are recorded in the provider header
 * (services/providers/bestbuy-provider.ts:37-39) but were
 * unenforced in code:
 * - Responses may be cached for at most 72 hours.
 * - Response links (click / addToCart URLs) expire in 7 days.
 *
 * These helpers answer "is this cached response / link still
 * usable under the terms?" so the display and refresh layers
 * can re-fetch after 72h and stop showing links after 7 days
 * instead of serving stale data past the terms.
 *
 * Wiring point (not done in Phase 2): the refresh leg should
 * treat a product whose last Best Buy fetch is older than
 * BESTBUY_CACHE_TTL_MS as due, and the display layer should
 * hide Best Buy links older than BESTBUY_LINK_TTL_MS.
 */

import { canonicalMerchantSlug } from '@/lib/merchant-slugs';

/** Best Buy terms: a cached API response is usable for 72 hours. */
export const BESTBUY_CACHE_TTL_MS = 72 * 60 * 60 * 1000;

/** Best Buy terms: a response link is usable for 7 days. */
export const BESTBUY_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function parseTime(value: string | Date | null | undefined): number | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.getTime() : null;
}

/**
 * True when a cached Best Buy response is older than the 72-hour
 * terms limit (or has no usable fetch time — unknown age is
 * treated as expired, never as fresh).
 */
export function isBestBuyCacheExpired(
  fetchedAt: string | Date | null | undefined,
  now: Date = new Date()
): boolean {
  const fetchedMs = parseTime(fetchedAt);
  if (fetchedMs === null) return true;
  return now.getTime() - fetchedMs > BESTBUY_CACHE_TTL_MS;
}

/**
 * True when a Best Buy response link is older than the 7-day
 * terms limit (or has no usable fetch time — unknown age is
 * treated as expired, never as fresh).
 */
export function isBestBuyLinkExpired(
  fetchedAt: string | Date | null | undefined,
  now: Date = new Date()
): boolean {
  const fetchedMs = parseTime(fetchedAt);
  if (fetchedMs === null) return true;
  return now.getTime() - fetchedMs > BESTBUY_LINK_TTL_MS;
}

// ---------------------------------------------------------------------------
// Phase 3 — wiring helpers (pure, no DB, no network).
// ---------------------------------------------------------------------------

/**
 * True when a Best Buy source must NOT be re-fetched yet: the
 * cached response is still within the 72-hour terms limit. Only
 * Best Buy is ever skipped — every other merchant always fetches.
 * Unknown last-fetched time counts as expired (fetch proceeds).
 */
export function shouldSkipBestBuyFetch(
  retailerSlug: string | null | undefined,
  lastFetchedAt: string | Date | null | undefined,
  now: Date = new Date()
): boolean {
  // The canonical merchants-table slug is 'best-buy' (with a
  // hyphen); 'bestbuy' is the provider key, not the slug.
  if (canonicalMerchantSlug(retailerSlug) !== 'best-buy') return false;
  return !isBestBuyCacheExpired(lastFetchedAt, now);
}

/**
 * True when a merchant link must not be shown: only Best Buy
 * links expire under the terms (7 days from the fetch that
 * issued them). Every other merchant's link is unaffected.
 * `lastSyncedAt` is the merchant row's last_synced_at — the fetch
 * that issued the link; unknown age counts as expired.
 */
export function isMerchantLinkExpired(
  retailerSlug: string | null | undefined,
  lastSyncedAt: string | Date | null | undefined,
  now: Date = new Date()
): boolean {
  // The canonical merchants-table slug is 'best-buy' (with a
  // hyphen); 'bestbuy' is the provider key, not the slug.
  if (canonicalMerchantSlug(retailerSlug) !== 'best-buy') return false;
  return isBestBuyLinkExpired(lastSyncedAt, now);
}

export interface MerchantLinkRow {
  merchantId: string;
  url: string | null;
  lastSyncedAt: string | null;
}

/**
 * Null the URL of every expired Best Buy link in a listing set,
 * leaving the rows (price, "Last checked") untouched: the terms
 * expire the LINK, not the listing. Non-Best Buy rows and fresh
 * Best Buy links pass through unchanged. `slugByMerchantId` maps
 * merchant ids to their canonical slugs.
 */
export function expireBestBuyLinks<T extends MerchantLinkRow>(
  listings: T[],
  slugByMerchantId: Map<string, string>,
  now: Date = new Date()
): T[] {
  return listings.map((listing) => {
    const slug = slugByMerchantId.get(listing.merchantId) ?? null;
    if (!isMerchantLinkExpired(slug, listing.lastSyncedAt, now)) return listing;
    return { ...listing, url: null };
  });
}
