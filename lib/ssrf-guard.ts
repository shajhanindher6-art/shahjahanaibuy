/**
 * SSRF guard — URL-agnostic (M-134, Cycle 2, 2026-11-23).
 *
 * Extracted verbatim from services/visual-search.ts, where it lived
 * as the image-only `isSafePublicImageUrl`. The logic is identical;
 * only the name changed, because the same check now guards every
 * server-side outbound fetch, not just image fetches:
 *
 *   - services/visual-search.ts (image fetch, via the re-exported
 *     `isSafePublicImageUrl` wrapper — existing import sites
 *     unchanged)
 *   - lib/generic-webhook.ts, services/pipeline/image-processing.ts,
 *     services/providers/csv-provider.ts, app/api/v1/settings/webhooks
 *     (all via the visual-search re-export)
 *   - lib/product-translations.ts (translation provider endpoint —
 *     the one remaining unguarded outbound fetch found by the M-134
 *     trace; env-configured endpoint, so it is owner-controlled,
 *     but a mistyped endpoint must still fail closed, never reach
 *     169.254.169.254 or localhost with an API key in the header)
 *
 * Everything else server-side either fetches a fixed vendor host
 * (SerpAPI, Hugging Face, Best Buy, Walmart, WhatsApp, Telegram,
 * open.er-api.com, Turnstile — the URL is a constant, the user
 * value only ever travels as a query parameter) or never fetches
 * at all (eBay provider returns null; Apify is behind a kill
 * switch that throws before fetch). Client-side fetches are
 * same-origin /api/... calls and are out of scope.
 *
 * How it works: isPublicImageUrl (kept in visual-search.ts) is
 * only a protocol check — it cannot stop a server-side fetch from
 * reaching a private address. Before any bytes are fetched, the
 * host is DNS-resolved server-side and EVERY returned address
 * must be a public IP. Redirects are followed manually by the
 * caller and each redirect target is validated the same way, so a
 * public URL cannot 302 to 169.254.169.254, localhost, or any
 * RFC-1918 address. Any failure (bad URL, unresolvable host, DNS
 * error) rejects — fail closed. No host allowlist: no merchant
 * host is known yet (audit item 39, explicitly blocked).
 *
 * Residual limitation (documented, not hidden): the address is
 * checked at validation time, while fetch resolves the host again
 * at request time, so a DNS-rebinding host could in theory answer
 * differently between the two lookups. Closing that gap needs an
 * IP-pinned fetch (custom lookup/dial), which Node's fetch does
 * not offer — out of scope for this item.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

function isPrivateIpv4Address(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  // Malformed literal: fail closed.
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 — "this network" / unspecified
  if (a === 10) return true; // RFC-1918 10/8
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 127) return true; // loopback 127/8
  if (a === 169 && b === 254) return true; // link-local 169.254/16 (incl. cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC-1918 172.16/12
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments 192.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1 192.0.2/24
  if (a === 192 && b === 168) return true; // RFC-1918 192.168/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2 198.51.100/24
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3 203.0.113/24
  if (a >= 224) return true; // multicast 224/4 + reserved 240/4
  return false;
}

function isPrivateIpv6Address(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true; // loopback / unspecified
  // IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:7f00:1) — unwrap and
  // judge the embedded IPv4 address.
  if (lower.startsWith('::ffff:')) {
    const rest = lower.slice('::ffff:'.length);
    if (rest.includes('.')) return isPrivateIpv4Address(rest);
    const groups = rest.split(':');
    if (groups.length === 2) {
      const hi = parseInt(groups[0], 16);
      const lo = parseInt(groups[1], 16);
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        return isPrivateIpv4Address(
          `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
        );
      }
    }
    return true; // unparseable mapped form: fail closed
  }
  const firstGroup = parseInt(lower.split(':')[0] || '', 16);
  if (Number.isNaN(firstGroup)) return true; // malformed: fail closed
  if (firstGroup >= 0xfe80 && firstGroup <= 0xfebf) return true; // link-local fe80::/10
  if (firstGroup >= 0xfc00 && firstGroup <= 0xfdff) return true; // unique-local fc00::/7
  if (firstGroup >= 0xff00) return true; // multicast ff00::/8
  if (lower.startsWith('2001:db8')) return true; // documentation 2001:db8::/32
  return false;
}

/** True when the IP is loopback, private, link-local, or otherwise non-public. Non-IP input fails closed. */
export function isPrivateIpAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isPrivateIpv4Address(ip);
  if (family === 6) return isPrivateIpv6Address(ip);
  return true;
}

/**
 * Async SSRF guard: http(s) only, and every address the host
 * resolves to must be public. Literal IPs are checked directly
 * (no DNS); hostnames are resolved with dns/promises and ALL
 * returned addresses are checked, not just the first. DNS failure
 * or an empty answer rejects (fail closed).
 */
export async function isSafePublicUrl(value: string): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname;
  if (!host) return false;
  if (isIP(host) !== 0) return !isPrivateIpAddress(host);
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    return false; // DNS failure: fail closed
  }
  if (!addresses || addresses.length === 0) return false;
  return addresses.every((a) => !isPrivateIpAddress(a.address));
}
