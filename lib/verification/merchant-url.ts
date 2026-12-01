/**
 * Phase 2 — merchant product-page URL validation.
 *
 * Pure functions, no DB, no network.
 *
 * The live catalog's exact defect (Phase 1): all 20 merchant rows
 * carry search-page URLs, not product pages, and nothing anywhere
 * distinguished the two — the intake schema checks URL *shape*
 * only (`z.string().url()`), and every provider mapper accepted
 * its `url` field verbatim. A feed row pointing at an unrelated
 * host, or at a merchant's own search page, passed every gate.
 *
 * This module answers one question: "does this URL look like a
 * product page on the merchant it claims to come from?" It checks
 * two things, both fail-closed for known merchants:
 *
 * 1. Host — the URL's host must be the merchant's own domain
 *    (exact host or a subdomain of it; `bestbuy.com.evil.com`
 *    does not match `bestbuy.com`).
 * 2. Search page — the path must not look like the merchant's
 *    search results page (Best Buy `/site/searchpage.jsp`,
 *    eBay `/sch/…`, Walmart `/search…`, DHGate `/search…`).
 *
 * It is a floor, not a proof: a homepage URL on the right host
 * passes (the host is right, the path is not a search page), and
 * a well-formed product URL on the right host is not proven to
 * be the *same* product — that is the matcher's job. Unknown
 * retailers have no rule (`ruleApplied: false`); the check passes
 * vacuously rather than inventing a rule for a merchant nobody
 * has mapped yet.
 */

export interface MerchantUrlValidation {
  valid: boolean;
  /** Human-readable reason when invalid, otherwise null. */
  reason: string | null;
  /** False when no rule exists for this retailer. */
  ruleApplied: boolean;
}

interface MerchantUrlRule {
  /** Allowed hosts (bare domain; subdomains match). */
  hosts: string[];
  /** Path patterns that mark a search-results page. */
  searchPathPatterns: RegExp[];
}

const MERCHANT_URL_RULES: Record<string, MerchantUrlRule> = {
  bestbuy: {
    hosts: ['bestbuy.com'],
    searchPathPatterns: [/searchpage/i, /\/search\b/i],
  },
  ebay: {
    hosts: ['ebay.com'],
    searchPathPatterns: [/^\/sch\//i],
  },
  walmart: {
    hosts: ['walmart.com'],
    searchPathPatterns: [/^\/search/i],
  },
  dhgate: {
    hosts: ['dhgate.com'],
    searchPathPatterns: [/\/search/i],
  },
};

function canonicalRetailerSlug(retailerSlug: string): string {
  return retailerSlug.toLowerCase().replace(/-/g, '').trim();
}

function hostMatches(hostname: string, allowed: string): boolean {
  const host = hostname.toLowerCase();
  return host === allowed || host.endsWith(`.${allowed}`);
}

/**
 * Validate a product-page URL against its merchant's rules.
 * Returns `{ valid: true }` for unknown retailers (no rule) and
 * for URLs that pass; `{ valid: false, reason }` otherwise.
 */
export function validateMerchantUrl(
  retailerSlug: string | null | undefined,
  url: string | null | undefined
): MerchantUrlValidation {
  const slug = canonicalRetailerSlug(retailerSlug ?? '');
  const rule = MERCHANT_URL_RULES[slug];
  if (!rule) return { valid: true, reason: null, ruleApplied: false };
  if (url == null || String(url).trim() === '') {
    return { valid: false, reason: 'URL is empty', ruleApplied: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(String(url).trim());
  } catch {
    return { valid: false, reason: 'URL is not parseable', ruleApplied: true };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, reason: 'URL must be http(s)', ruleApplied: true };
  }
  if (!rule.hosts.some((host) => hostMatches(parsed.hostname, host))) {
    return {
      valid: false,
      reason: `URL host "${parsed.hostname}" is not a ${slug} host`,
      ruleApplied: true,
    };
  }
  if (rule.searchPathPatterns.some((pattern) => pattern.test(parsed.pathname))) {
    return {
      valid: false,
      reason: 'URL looks like a search-results page, not a product page',
      ruleApplied: true,
    };
  }
  return { valid: true, reason: null, ruleApplied: true };
}

// ---------------------------------------------------------------------------
// Cycle 3 (M-57) — optional liveness probe for intake preview.
// ---------------------------------------------------------------------------

/** Liveness verdict for one merchant listing URL. */
export type LinkLivenessStatus = 'live' | 'dead' | 'unverified';

export interface LinkLivenessResult {
  status: LinkLivenessStatus;
  /** HTTP status when the probe got a response (undefined otherwise). */
  httpStatus?: number;
  /** Plain-language reason for the verdict (shown in the preview). */
  detail: string;
  /** ISO timestamp of the probe. */
  checkedAt: string;
}

/**
 * Hostnames that must never be fetched by the probe (SSRF guard).
 * Localhost names and `.local` / `.internal` / `.lan` suffixes are
 * never merchant hosts; a URL on one of them fails the merchant
 * host check anyway, but it is rejected here first so no request
 * is ever attempted against it.
 */
const BLOCKED_HOST_SUFFIXES = ['.local', '.localhost', '.internal', '.lan'];

/** True when the hostname is localhost or a local-network name. */
function isBlockedProbeHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost') return true;
  return BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * True when the hostname is an IP literal in a non-public range
 * (loopback, private, link-local, unspecified, CGNAT). Public
 * merchant hosts are DNS names; an IP literal is never a genuine
 * merchant product URL, and fetching one could reach an internal
 * service (SSRF). IPv4-mapped IPv6 forms are checked after
 * unwrapping.
 */
function isNonPublicIpLiteral(hostname: string): boolean {
  let host = hostname.toLowerCase();
  // Strip IPv6 brackets and unwrap ::ffff:a.b.c.d.
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.startsWith('::ffff:')) host = host.slice('::ffff:'.length);
  if (host === '::1' || host === '::') return true;
  // IPv6 private / link-local / unique-local prefixes.
  if (
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe8') ||
    host.startsWith('fe9') ||
    host.startsWith('fea') ||
    host.startsWith('feb')
  ) {
    return true;
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) return false;
  const octets = v4.slice(1).map(Number);
  if (octets.some((o) => o > 255)) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

/**
 * Probe one merchant listing URL with a HEAD request and report
 * whether it is live.
 *
 * Best-effort by design — this is a preview-time flag, never a
 * gate: a probe that cannot tell is 'unverified', not 'dead'.
 * Verdicts:
 *   - 'live' — the merchant answered 2xx/3xx (redirects followed).
 *   - 'dead' — the merchant answered 404/410: the page is gone.
 *   - 'unverified' — anything else: a bot-wall / rate-limit /
 *     server error (403/429/5xx), a timeout, a network error, or
 *     a URL that fails the syntax/host floor check. A merchant
 *     that blocks HEAD requests reads as 'unverified', never as
 *     a dead link — blocking a bot is not proof the page is gone.
 *
 * SSRF-guarded: the URL must first pass `validateMerchantUrl`
 * for its merchant (host must be the merchant's own domain), the
 * protocol must be http(s), and localhost / private-IP-literal
 * hosts are never fetched. Unknown retailers have no host rule,
 * so they are never probed — the verdict is 'unverified' with
 * the reason, instead of fetching an unmapped host.
 *
 * Never throws: every failure mode returns an 'unverified'
 * result, so a preview can never fail over liveness.
 */
export async function probeMerchantUrlLiveness(
  retailerSlug: string | null | undefined,
  url: string | null | undefined,
  options?: {
    /** Test-only / custom fetch implementation (defaults to global fetch). */
    fetchFn?: typeof fetch;
    /** Abort the HEAD request after this many ms (default 5000). */
    timeoutMs?: number;
  }
): Promise<LinkLivenessResult> {
  const checkedAt = new Date().toISOString();
  const unverified = (detail: string): LinkLivenessResult => ({
    status: 'unverified',
    detail,
    checkedAt,
  });
  // The floor check is the SSRF guard: only a URL on the
  // merchant's own domain is ever fetched.
  const floor = validateMerchantUrl(retailerSlug, url);
  if (!floor.valid) {
    return unverified(floor.reason ?? 'Invalid listing URL');
  }
  if (!floor.ruleApplied) {
    return unverified('No host rule for this retailer — link not probed');
  }
  const trimmed = String(url).trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return unverified('URL is not parseable');
  }
  if (isBlockedProbeHost(parsed.hostname) || isNonPublicIpLiteral(parsed.hostname)) {
    return unverified('URL host is not a public merchant host — link not probed');
  }
  const fetchFn = options?.fetchFn ?? fetch;
  const timeoutMs = options?.timeoutMs ?? 5000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(trimmed, {
      method: 'HEAD',
      redirect: 'follow',
      signal: controller.signal,
    });
    const status = response.status;
    if (status >= 200 && status < 400) {
      return { status: 'live', httpStatus: status, detail: 'Merchant page answered', checkedAt };
    }
    if (status === 404 || status === 410) {
      return {
        status: 'dead',
        httpStatus: status,
        detail: 'Merchant page not found (HTTP ' + status + ')',
        checkedAt,
      };
    }
    return unverified(
      `Merchant answered HTTP ${status} — liveness could not be confirmed`
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return unverified(`Probe timed out after ${timeoutMs} ms`);
    }
    return unverified('Probe failed — liveness could not be confirmed');
  } finally {
    clearTimeout(timer);
  }
}
