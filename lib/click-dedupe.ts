/**
 * Affiliate click dedupe (Cycle 4, M-06-adjacent M-55).
 *
 * GET /go and POST /api/v1/affiliate/geo-click are public with
 * only a 60/min/IP rate-limit bucket, so one browser re-hitting
 * the same merchant link inflates `affiliate_geo_clicks` with
 * repeat rows for a single click. A repeat of the same
 * IP + user-agent + target URL inside a short window is not a
 * new click and is not stored again. The redirect / beacon
 * response is unaffected — dedupe only ever skips a duplicate
 * INSERT, never navigation.
 *
 * PRIVACY, BY DESIGN (same rule as the click table itself):
 * no IP address, user agent, or user id is stored or persisted
 * anywhere here. The window map keys on a one-way SHA-256 hash
 * of IP + user-agent + target URL, held in memory only for the
 * window, then forgotten. Nothing is written to the database
 * for dedupe purposes.
 *
 * Storage is in-memory, like the referral dedupe
 * (lib/referral-dedupe.ts) and the rate-limit fallback buckets:
 * it resets on deploy/restart and is per-instance. That is the
 * accepted trade-off — the click rows stay the source of truth,
 * a missed dedupe only ever over-counts a vanity metric, never
 * money. A durable cross-instance dedupe would need a
 * fingerprint column on affiliate_geo_clicks, which would store
 * a value derived from IP + user-agent and contradict the
 * table's no-IP/no-UA design — deliberately not done.
 */

import { createHash } from 'node:crypto';

/** A repeat click inside this window is not stored again. */
export const CLICK_DEDUPE_WINDOW_MS = 60 * 1000;

/** Hard cap on remembered fingerprints — the map is pruned on every write. */
export const CLICK_DEDUPE_MAX_ENTRIES = 5000;

/** One-way fingerprint of one click: IP + user-agent + target URL. Never stored raw. */
export function buildClickFingerprint(
  ip: string | null | undefined,
  userAgent: string | null | undefined,
  targetUrl: string
): string {
  return createHash('sha256')
    .update(`${ip ?? ''}\n${userAgent ?? ''}\n${targetUrl}`)
    .digest('hex');
}

// Fingerprint → timestamp (ms) of the last stored click.
const recentClicks = new Map<string, number>();

function prune(now: number): void {
  for (const [key, at] of recentClicks) {
    if (now - at > CLICK_DEDUPE_WINDOW_MS) recentClicks.delete(key);
  }
}

/**
 * True when this click must NOT be stored again: the same
 * fingerprint was stored inside the window. Does NOT record —
 * call recordClickDedupe only after the insert succeeds (so a
 * failed insert does not burn the window).
 */
export function isDuplicateClick(fingerprint: string, now: number = Date.now()): boolean {
  const at = recentClicks.get(fingerprint);
  return at !== undefined && now - at < CLICK_DEDUPE_WINDOW_MS;
}

/** Record a stored click so repeats inside the window dedupe. */
export function recordClickDedupe(fingerprint: string, now: number = Date.now()): void {
  prune(now);
  if (recentClicks.size >= CLICK_DEDUPE_MAX_ENTRIES) {
    // Evict the oldest entry rather than growing without bound.
    const oldest = recentClicks.keys().next();
    if (!oldest.done) recentClicks.delete(oldest.value);
  }
  recentClicks.set(fingerprint, now);
}

/** Test-only reset for the in-memory window. */
export function clearClickDedupe(): void {
  recentClicks.clear();
}
