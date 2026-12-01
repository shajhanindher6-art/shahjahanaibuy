/**
 * Safe post-sign-in redirect validation (security fix 2026-11-05).
 *
 * The sign-in page used to `router.push()` whatever `?redirect=` said,
 * so `.../sign-in?redirect=https://evil.example` sent a freshly
 * signed-in user to an attacker's page — a classic phishing enabler.
 *
 * Only same-origin paths are allowed: must start with a single `/`
 * (so `https://…`, `//evil.com` and `/\evil.com` are all rejected).
 * Everything else falls back to `/dashboard` at the call site.
 *
 * Repair Agent A (A9): decode-then-revalidate. The checks used to
 * run on the raw value, so an encoded slash smuggled a bypass past
 * them (`%2F%2Fevil.com` starts with `%`, not `/`, so it passed the
 * prefix checks — and a router that decodes it later would treat it
 * as `//evil.com`). The value is now decoded FIRST and every check
 * runs on the decoded form; a malformed escape or a control
 * character in the decoded value rejects outright.
 */
export function isSafeRedirectPath(value: string | null | undefined): boolean {
  if (!value) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Malformed %-escape (e.g. `%zz`, dangling `%`) — never trusted.
    return false;
  }
  if (!decoded.startsWith('/')) return false;
  if (decoded.startsWith('//')) return false;
  if (decoded.startsWith('/\\')) return false;
  // Control characters (incl. NUL / CR / LF) have no place in a
  // redirect path — they are smuggling / header-injection material.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return false;
  return true;
}
