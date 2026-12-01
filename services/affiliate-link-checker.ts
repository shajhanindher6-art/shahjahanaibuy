/**
 * Affiliate-link checker (Cycle 4, M-97).
 *
 * No broken-affiliate-link monitoring existed: dead merchant
 * links could sit in the catalog indefinitely (only a curator
 * rule about dead links blocking a slot mentioned them — no
 * monitor ran). This module HEAD-checks the live
 * `merchant_products` URLs and reports which are dead, so the
 * admin data-quality view can flag them for review.
 *
 * SSRF GUARD (do not weaken): a URL is checked ONLY when it is
 * http(s) AND its host passes isTrackableClickHost against the
 * merchant/directory allowlist (the same gate /go and the
 * geo-click beacon use). Anything else — a non-http(s) scheme,
 * an unlisted host, a literal IP, localhost — is never fetched:
 * it is reported as 'skipped', not probed. The checker therefore
 * cannot be pointed at internal hosts even by a crafted
 * merchant_products row.
 *
 * HONESTY: a network error, timeout, or non-2xx/3xx response is
 * reported as 'error'/'dead' with the detail — never silently
 * dropped, never counted as alive. A 3xx is alive when the
 * redirect resolves (fetch follows redirects; a redirect loop
 * or a dead redirect target surfaces as an error). The checker
 * is READ-ONLY: it writes nothing, it only reports. Scheduling
 * (how often it runs) is the owner's decision — see
 * scripts/check-affiliate-links.ts.
 */

import type { AnySupabaseClient } from '@/lib/supabase/types';
import { logger } from '@/lib/config/logger';
import { mapWithConcurrencyLimit } from '@/lib/with-concurrency';
import { isTrackableClickHost } from '@/services/affiliate-geo';
import { LOCAL_STORES, GLOBAL_STORES } from '@/lib/stores';

/** Per-request timeout for one HEAD probe. */
export const AFFILIATE_LINK_CHECK_TIMEOUT_MS = 8000;
/** Default cap on URLs checked in one run (admin on-demand runs use 50). */
export const AFFILIATE_LINK_CHECK_DEFAULT_LIMIT = 200;
/** Bounded concurrency for the HEAD probes. */
export const AFFILIATE_LINK_CHECK_CONCURRENCY = 5;

export type AffiliateLinkStatus = 'alive' | 'dead' | 'error' | 'skipped';

export interface AffiliateLinkCheckResult {
  url: string;
  productId: string | null;
  status: AffiliateLinkStatus;
  /** Final HTTP status when a response was received, null otherwise. */
  httpStatus: number | null;
  /** Short reason for dead/error/skipped (never a raw stack). */
  error: string | null;
}

export interface AffiliateLinkCheckSummary {
  checkedAt: string;
  checked: number;
  alive: number;
  dead: number;
  errored: number;
  skipped: number;
  results: AffiliateLinkCheckResult[];
}

/** Directory hosts, as in the /go and geo-click routes. */
export function knownStoreHosts(): Set<string> {
  const hosts = new Set<string>();
  for (const store of [...LOCAL_STORES, ...GLOBAL_STORES]) {
    try {
      hosts.add(new URL(store.websiteUrl).hostname.toLowerCase());
    } catch {
      // A malformed registry URL simply contributes no host.
    }
  }
  return hosts;
}

/**
 * One HEAD probe. `fetchFn` is injectable for tests (defaults to
 * the global fetch). Never throws for a dead/error URL — the
 * outcome is the return value.
 */
export async function checkAffiliateLinkUrl(
  url: string,
  productId: string | null = null,
  fetchFn: typeof fetch = fetch,
  knownHosts: Set<string> = knownStoreHosts()
): Promise<AffiliateLinkCheckResult> {
  const skipped = (error: string): AffiliateLinkCheckResult => ({
    url,
    productId,
    status: 'skipped',
    httpStatus: null,
    error,
  });
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return skipped('not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return skipped('not an http(s) URL');
  }
  if (!isTrackableClickHost(parsed.hostname, knownHosts)) {
    return skipped('host is not a trackable merchant host');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AFFILIATE_LINK_CHECK_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method: 'HEAD',
      signal: controller.signal,
      redirect: 'follow',
    });
    if (res.status >= 200 && res.status < 400) {
      return { url, productId, status: 'alive', httpStatus: res.status, error: null };
    }
    return {
      url,
      productId,
      status: 'dead',
      httpStatus: res.status,
      error: `HTTP ${res.status}`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      url,
      productId,
      status: 'error',
      httpStatus: null,
      error: message.includes('abort') ? 'timed out' : message.slice(0, 200),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check the live merchant_products URLs (distinct, most recent
 * first, up to `limit`). A missing table or a failed read is an
 * honest empty summary (checked 0 + a note in the log), never a
 * throw and never an invented "all alive".
 */
export async function checkAffiliateLinks(
  supabase: AnySupabaseClient,
  opts: {
    limit?: number;
    fetchFn?: typeof fetch;
    concurrency?: number;
  } = {}
): Promise<AffiliateLinkCheckSummary> {
  const checkedAt = new Date().toISOString();
  const limit = Math.max(1, Math.min(1000, opts.limit ?? AFFILIATE_LINK_CHECK_DEFAULT_LIMIT));
  const empty: AffiliateLinkCheckSummary = {
    checkedAt,
    checked: 0,
    alive: 0,
    dead: 0,
    errored: 0,
    skipped: 0,
    results: [],
  };
  let rows: Array<{ product_id: string | null; url: string | null }> = [];
  try {
    const { data, error } = await supabase
      .from('merchant_products')
      .select('product_id, url')
      .not('url', 'is', null)
      .is('deleted_at', null)
      .order('updated_at', { ascending: false })
      .limit(limit);
    if (error || !data) {
      if (error) {
        logger.warn('checkAffiliateLinks: merchant_products read failed', {
          error: error.message,
        });
      }
      return empty;
    }
    rows = data as typeof rows;
  } catch (err) {
    logger.warn('checkAffiliateLinks: merchant_products read threw', {
      error: String(err),
    });
    return empty;
  }

  // Distinct URLs only — one product per URL is enough to flag it.
  const seen = new Set<string>();
  const targets: Array<{ productId: string | null; url: string }> = [];
  for (const row of rows) {
    if (!row.url || seen.has(row.url)) continue;
    seen.add(row.url);
    targets.push({ productId: row.product_id, url: row.url });
  }

  const knownHosts = knownStoreHosts();
  const results = await mapWithConcurrencyLimit(
    targets,
    opts.concurrency ?? AFFILIATE_LINK_CHECK_CONCURRENCY,
    (target) => checkAffiliateLinkUrl(target.url, target.productId, opts.fetchFn ?? fetch, knownHosts)
  );

  return {
    checkedAt,
    checked: results.length,
    alive: results.filter((r) => r.status === 'alive').length,
    dead: results.filter((r) => r.status === 'dead').length,
    errored: results.filter((r) => r.status === 'error').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    results,
  };
}
