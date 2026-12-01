/**
 * API v1 affiliate transform endpoint — Step B.
 * POST /api/v1/affiliate/transform — batch-transform client-rendered
 * store links (e.g. the arbitrage table) through the geo affiliate
 * engine, server-side.
 *
 * Body: { urls: string[] } (1–20 URLs, each ≤ 2048 chars).
 * Response: { urls: (string | null)[] } in the same order, plus
 * meta.affiliateEnabled. A URL that cannot be transformed (unknown
 * host, unparseable, over the length cap) is returned unchanged;
 * a non-string entry returns null.
 *
 * ANTI-ABUSE: only hostnames from the stores directory
 * (LOCAL_STORES + GLOBAL_STORES websiteUrl hosts) or the big-retailer
 * families (see isTransformableHost) are transformed. Anything else
 * passes through untouched, so this endpoint can never wrap
 * arbitrary URLs through an affiliate redirect.
 *
 * No tag values are ever returned as config — only final URLs, the
 * same strings the shopper would see in a link href.
 */

import type { NextRequest } from 'next/server';
import { apiSuccess, badRequest, internalError } from '@/lib/api/responses';
import { logApiRequest, rateLimitResponse, getClientIp } from '@/lib/api/middleware';
import { logApiError } from '@/lib/api/error-logging';
import {
  buildGeoAffiliateUrl,
  isGeoAffiliateEnabled,
  isTransformableHost,
  resolveGeoCountry,
} from '@/services/affiliate-geo';
import { LOCAL_STORES, GLOBAL_STORES } from '@/lib/stores';
import { validateBody, affiliateTransformSchema } from '@/lib/api/validation';

const MAX_URLS = 20;
const MAX_URL_LEN = 2048;

function knownStoreHosts(): Set<string> {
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

export async function POST(request: NextRequest) {
  logApiRequest(request, { endpoint: 'affiliate.transform' });
  // Section 21–25, Stage J, J-P2-3 — wired: the transform is
  // pure sync URL work, so bad input is still a 4xx (unlogged by
  // design) — but an unexpected throw is now caught and logged via
  // logApiError instead of surfacing as an unlogged 500.
  // Pure URL transform, no DB write — still cap per IP so the
  // batch endpoint cannot be used as a free proxy loop.
  // Redis-backed when Upstash is configured, in-memory fallback otherwise.
  const limited = await rateLimitResponse(`affiliate.transform:${getClientIp(request)}`, 30);
  if (limited) return limited;

  try {
    return await transformAffiliateUrls(request);
  } catch (err) {
    logApiError(err, { request, route: 'affiliate.transform', status: 500 });
    return internalError('Affiliate transform failed unexpectedly');
  }
}

async function transformAffiliateUrls(request: NextRequest) {
  const body: unknown = await request.json().catch(() => null);
  // M-30 (Cycle 2) — schema gate (was hand-rolled). A non-string
  // entry now 400s instead of returning null per entry; both
  // in-repo callers send string arrays only, and the route's own
  // 1–20 count check below keeps its message.
  const validation = validateBody(affiliateTransformSchema, body ?? {});
  if (!validation.success) {
    const firstError = Object.values(validation.errors).flat()[0];
    return badRequest(firstError ?? 'Invalid request body');
  }
  const urls = validation.data;
  const list = urls.urls;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_URLS) {
    return badRequest('urls must be a non-empty array of at most 20 URLs');
  }

  const country = resolveGeoCountry(
    request.headers.get('x-vercel-ip-country'),
    request.cookies.get('sb-country')?.value ?? null
  );
  const hosts = knownStoreHosts();

  const out = list.map((entry) => {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_URL_LEN) {
      return null;
    }
    let host: string;
    try {
      host = new URL(entry).hostname.toLowerCase();
    } catch {
      return entry;
    }
    if (!isTransformableHost(host, hosts)) return entry;
    return buildGeoAffiliateUrl(entry, country);
  });

  return apiSuccess({ urls: out }, 200, {
    affiliateEnabled: isGeoAffiliateEnabled(),
  });
}
