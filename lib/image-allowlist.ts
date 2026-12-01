/**
 * Sections 21–25, Stage K (K6) — product image host allowlist.
 *
 * The image pipeline is URL-only today and `validateImageUrl`
 * (lib/image-url.ts) accepts any public https host, because no
 * merchant image host list exists. This module is the allowlist
 * itself, so the upload path has something fail-closed to check
 * against once hosts are known:
 *
 * - FAIL-CLOSED: an empty list rejects EVERYTHING. The host list
 *   is owner-gated — no merchant image host is known yet — so
 *   until the owner supplies hosts via `IMAGE_ALLOWED_HOSTS`
 *   (comma-separated, e.g. `cdn.example.com,images.merchant.com`),
 *   no host is allowed.
 * - Exact-host match only (case-insensitive, port-insensitive —
 *   the URL's hostname is compared, so `https://host:8443/x.jpg`
 *   matches a listed `host`). Subdomains do NOT match: a listed
 *   `example.com` does not allow `evil.example.com`; the owner
 *   lists each host explicitly.
 * - Pure function, no DB, no network: `isAllowedImageHost` takes
 *   the list as an argument (defaulting to the env list) so
 *   callers and tests never depend on ambient env.
 *
 * NOT wired into `validateImageUrl` / `processImages` yet, on
 * purpose: wiring a fail-closed empty list into the live path
 * would reject every image today. The integration point is the
 * upload path (`uploadToStorage` in
 * services/pipeline/image-processing.ts, itself a placeholder —
 * K7): when a real upload lands, it must accept only URLs whose
 * host passes `isAllowedImageHost`, and the owner must supply
 * `IMAGE_ALLOWED_HOSTS` first.
 *
 * Phase 4 (Audit 3) — RENDER gate. `isRenderableImageUrl` is the
 * single choke point for anything that puts a stored image URL in
 * front of a visitor or a crawler: it requires the canonical
 * `validateImageUrl` (https-only, no IP literal, no credentials)
 * AND, when hosts are configured, the allowlist. When no hosts
 * are configured it falls back to the validator alone — the
 * allowlist is unconfigured, not "allow everything", and a
 * fail-closed empty list wired into rendering would blank every
 * product image today. Client components read the same function:
 * `IMAGE_ALLOWED_HOSTS` is not a NEXT_PUBLIC_ var, so in a
 * browser bundle the list reads empty and the gate is
 * validator-only there; server-side callers (OG / JSON-LD) get
 * the strict allowlist check once the owner configures hosts.
 */

import { validateImageUrl } from '@/lib/image-url';

/** Hosts from `IMAGE_ALLOWED_HOSTS` (comma-separated), lower-cased, deduped. Empty when unset. */

/** Hosts from `IMAGE_ALLOWED_HOSTS` (comma-separated), lower-cased, deduped. Empty when unset. */
export function getAllowedImageHosts(): string[] {
  const raw = process.env.IMAGE_ALLOWED_HOSTS ?? '';
  const hosts = raw
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host.length > 0);
  return [...new Set(hosts)];
}

/**
 * True only when the URL's hostname is exactly one of the allowed
 * hosts. Fail-closed on every side: an empty/missing list rejects
 * everything, an unparseable or non-https value rejects (Phase 4,
 * Audit 3 — the allowlist is scheme-blind without this: an
 * `http:` or `ftp:` URL on a listed host used to return true),
 * and a host that is merely a subdomain of a listed host rejects.
 *
 * FINAL 100%, F-P2-25 — this exact-host rule is the CANONICAL
 * allowlist. `services/pipeline/image-processing.ts` used to allow
 * subdomains via `endsWith('.' + host)`; it now delegates here, so
 * the two implementations can no longer disagree. Exact-host is
 * the stricter rule: a listed `example.com` must never silently
 * authorize `evil.example.com` — the owner lists each host
 * explicitly.
 */
export function isAllowedImageHost(
  value: unknown,
  allowedHosts: string[] = getAllowedImageHosts()
): boolean {
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) return false;
  const allowed = new Set(
    allowedHosts
      .map((host) => (typeof host === 'string' ? host.trim().toLowerCase() : ''))
      .filter((host) => host.length > 0)
  );
  if (allowed.size === 0) return false;
  if (typeof value !== 'string' || value.trim() === '') return false;
  let hostname: string;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'https:') return false;
    hostname = parsed.hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!hostname) return false;
  // Phase 4 (Audit 3): an IP-literal host is never allowlisted,
  // even if literally listed — same rule as validateImageUrl.
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname) || hostname.includes(':')) return false;
  return allowed.has(hostname);
}

export interface ImageAllowlistConfig {
  /** Lower-cased, deduped hosts from IMAGE_ALLOWED_HOSTS. */
  hosts: string[];
  /** True only when at least one host is configured. */
  configured: boolean;
  /**
   * Honest status line for admin/docs. When unconfigured it says
   * plainly that no merchant image host is known yet (F-P1-41,
   * owner-gated) — the allowlist is fail-closed, never "all hosts".
   */
  status: string;
}

/**
 * FINAL 100%, F-P1-08 — allowlist configuration as data: the
 * configured hosts, whether anything is configured at all, and
 * the honest status line. The actual host list is owner-gated
 * (F-P1-41): no merchant image host is known yet, so `hosts` is
 * empty until the owner supplies IMAGE_ALLOWED_HOSTS.
 */
export function getImageAllowlistConfig(): ImageAllowlistConfig {
  const hosts = getAllowedImageHosts();
  return {
    hosts,
    configured: hosts.length > 0,
    status:
      hosts.length > 0
        ? `${hosts.length} image host(s) allowlisted`
        : 'No image host allowlisted — IMAGE_ALLOWED_HOSTS is unset and no merchant image host is known yet (owner-gated, F-P1-41). Image storage upload is disabled until hosts are supplied.',
  };
}

/**
 * Phase 4 (Audit 3) — the RENDER gate. True only when the URL is
 * renderable in front of a visitor or a crawler:
 *
 * 1. `validateImageUrl` passes (https-only, no IP-literal host, no
 *    credentials, ≤2048 chars) — this alone already drops every
 *    `http:` / `data:` / `javascript:` / private-IP URL that the
 *    old validator used to accept.
 * 2. When hosts are configured (`allowedHosts` argument, defaulting
 *    to `IMAGE_ALLOWED_HOSTS`), the host must also be allowlisted.
 *    When no hosts are configured the gate is validator-only —
 *    the allowlist is unconfigured, and wiring its fail-closed
 *    empty list into rendering would blank every product image.
 *
 * Callers pass an explicit list in tests; production callers pass
 * nothing and read the env list. In a browser bundle the env list
 * reads empty (the var is not NEXT_PUBLIC_), so client components
 * get validator-only enforcement; server-side callers get the
 * strict check once the owner configures hosts.
 */
export function isRenderableImageUrl(
  value: unknown,
  allowedHosts: string[] | undefined = undefined
): boolean {
  if (!validateImageUrl(value).valid) return false;
  const hosts = allowedHosts ?? getAllowedImageHosts();
  if (hosts.length === 0) return true;
  return isAllowedImageHost(value, hosts);
}
