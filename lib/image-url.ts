/**
 * Section 20, §12 #94 — product image URL validation (review time).
 *
 * Pure function, no DB, no network. Intake stored `image_url`
 * with zero validation and rendered it raw in `<img>` — a
 * `data:` URL, a `javascript:` URL, a tracking-pixel host or a
 * 10 KB URL could be stored by any admin CSV upload. This is
 * the review-time gate: it runs in catalog intake (CSV + eBay,
 * which shares the same review) and in the pipeline image
 * processor, so a bad URL is rejected / dropped before it is
 * ever stored — never silently rewritten into something else.
 *
 * Rules:
 * - https ONLY — `http:` is rejected for stored images
 *   (mixed-content / downgrade risk; merchant CDNs serve https).
 *   `data:`, `javascript:`, `blob:`, `ftp:` and relative paths
 *   are all rejected too.
 * - Length cap (2048 chars) — over-long URLs are rejected, not
 *   truncated (truncation would store a broken URL).
 * - Host sanity — a real hostname with a dot (no `localhost`,
 *   no bare hostname, no IP-literal tricks via credentials);
 *   no embedded username/password (tracking / phishing shape);
 *   no whitespace or control characters.
 * - IP literals are rejected outright (Phase 4, Audit 3): an
 *   `https://192.168.1.1/x.jpg` URL passes the dot check but
 *   points at a private address — and the server-side fetch in
 *   the image pipeline would request it (see the SSRF guard in
 *   services/pipeline/image-processing.ts, M7 — this validator
 *   is the first line, the guard is the second).
 * - No host allowlist here: merchant image hosts are not known
 *   (Section 18 item 39 still blocked — no real merchant image
 *   host list exists), so any public https host is accepted and
 *   the CSP `img-src https:` rule is the backstop. An allowlist
 *   must wait for the owner image-host policy decision (§12 #102).
 *   The allowlist code itself now exists (lib/image-allowlist.ts,
 *   Sections 21–25 Stage K / K6 — fail-closed, empty until the
 *   owner supplies IMAGE_ALLOWED_HOSTS); it is not wired in here
 *   yet, because wiring an empty fail-closed list would reject
 *   every image. The integration point is the upload path.
 */

export const IMAGE_URL_MAX_LENGTH = 2048;

export interface ImageUrlValidation {
  valid: boolean;
  /** Trimmed URL when valid, otherwise null. */
  normalized: string | null;
  /** Human-readable reason when invalid, otherwise null. */
  reason: string | null;
}

/**
 * Validate a candidate image URL for STORAGE (default) — https-only.
 *
 * `opts.allowHttp` relaxes ONLY the scheme rule, for FEED data: merchant
 * feeds (Google Shopping format, DHGate) commonly carry `http:` image_link
 * values, and the feed transform drops the whole row on an invalid image —
 * so a strict https rule there would silently lose a large share of the
 * catalog over the image scheme alone. The feed validator still rejects
 * IP literals, credentials, over-long and malformed URLs (the real hazards);
 * the storage validator and the render gate enforce https before any URL is
 * stored or rendered. Never pass `allowHttp` for a stored/rendered URL.
 */
export function validateImageUrl(
  value: unknown,
  opts?: { allowHttp?: boolean }
): ImageUrlValidation {
  if (typeof value !== 'string' || value.trim() === '') {
    return { valid: false, normalized: null, reason: 'Image URL is empty' };
  }
  const url = value.trim();
  if (url.length > IMAGE_URL_MAX_LENGTH) {
    return {
      valid: false,
      normalized: null,
      reason: `Image URL is longer than ${IMAGE_URL_MAX_LENGTH} characters`,
    };
  }
  if (/[\s\x00-\x1f\x7f]/.test(url)) {
    return {
      valid: false,
      normalized: null,
      reason: 'Image URL contains whitespace or control characters',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { valid: false, normalized: null, reason: 'Image URL is not a valid URL' };
  }
  if (opts?.allowHttp ? parsed.protocol !== 'https:' && parsed.protocol !== 'http:' : parsed.protocol !== 'https:') {
    return {
      valid: false,
      normalized: null,
      reason: opts?.allowHttp
        ? `Image URL must use http or https, got "${parsed.protocol}"`
        : `Image URL must use https, got "${parsed.protocol}"`,
    };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return {
      valid: false,
      normalized: null,
      reason: 'Image URL must not contain embedded credentials',
    };
  }
  const hostname = parsed.hostname;
  // Phase 4 (Audit 3): reject IP-literal hosts outright — IPv4
  // (`192.168.1.1`) or IPv6 (`[::1]`, hostname contains ':').
  // Checked BEFORE the dot rule: an IPv6 literal has no dot, so
  // the dot check would report it as "no valid hostname" instead
  // of naming the real reason. A private-IP image URL passes
  // every other check here and would otherwise become a
  // server-side request at fetch time.
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname) || hostname.includes(':')) {
    return {
      valid: false,
      normalized: null,
      reason: 'Image URL must not use an IP-literal host',
    };
  }
  if (!hostname || !hostname.includes('.')) {
    return {
      valid: false,
      normalized: null,
      reason: 'Image URL must have a valid hostname',
    };
  }
  return { valid: true, normalized: url, reason: null };
}

/** Convenience boolean wrapper around `validateImageUrl`. */
export function isValidImageUrl(value: unknown): boolean {
  return validateImageUrl(value).valid;
}
