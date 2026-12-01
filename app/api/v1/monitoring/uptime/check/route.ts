/**
 * API v1 uptime check runner.
 * POST /api/v1/monitoring/uptime/check — run one in-app check and
 * record it in `uptime_checks` (migration 032).
 *
 * Auth: Bearer CRON_SECRET (same pattern as /api/v1/prices/refresh)
 * or an admin session. Fail-closed when CRON_SECRET is unset.
 * Schedule exactly ONE free cron job (e.g. cron-job.org, every
 * 5 minutes) against this endpoint — see docs/uptime.md. Do NOT
 * combine it with the 6-hour price-refresh cron.
 *
 * The check itself never throws: a failed fetch is recorded as a
 * down check (ok=false with the error), so a down site leaves
 * evidence instead of a missing row.
 *
 * Cycle 4 (M-116): after two consecutive failed checks for the
 * same target, the run auto-promotes to an incident in
 * `uptime_incidents` (status 'investigating') — a single failure
 * never promotes, and an already-open incident is never
 * duplicated. Wiring downtime alerts into the webhook hub is
 * still an owner decision (see docs/uptime.md).
 */

import type { NextRequest } from 'next/server';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import { apiSuccess, badRequest, internalError, serviceUnavailable } from '@/lib/api/responses';
import { logApiRequest, rateLimitResponse, getClientIp, requireAdmin } from '@/lib/api/middleware';
import { isCronAuthorized } from '@/lib/api/cron-auth';
import { isSafePublicUrl } from '@/lib/ssrf-guard';
import {
  DEFAULT_UPTIME_TARGET,
  maybeAutoPromoteUptimeIncident,
  runUptimeCheck,
} from '@/lib/uptime';

import { logApiError } from '@/lib/api/error-logging';
export const dynamic = 'force-dynamic';

// Section 20, §12 #55 — `maxDuration` 60 (matching the other five
// cron routes): Vercel Hobby caps serverless execution at 60s —
// DO NOT raise without a paid plan.
export const maxDuration = 60;

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Overnight B3 (H-6) — SSRF-guarded fetch for the uptime check.
 *
 * `runUptimeCheck` fetches with `redirect: 'follow'` and no
 * guard, so a public target could 302 to 169.254.169.254 or
 * localhost. This wrapper mirrors the manual-redirect loop in
 * services/visual-search.ts:497+ (same 3-redirect budget): every
 * URL — the target and each redirect hop — is validated with
 * the shared URL-agnostic guard (`isSafePublicUrl` in
 * lib/ssrf-guard.ts, NOT the image-specific
 * `isSafePublicImageUrl`) before it is fetched. An unsafe hop
 * throws, which `runUptimeCheck` records as a down check with
 * the error — the private address is never fetched. Passed as
 * the `fetchImpl` of `runUptimeCheck`, so the check's
 * never-throws contract is unchanged.
 */
const MAX_UPTIME_CHECK_REDIRECTS = 3;

async function fetchWithSsrfGuard(
  input: string | URL | Request,
  init?: RequestInit,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const startUrl = input instanceof Request ? input.url : input.toString();
  let currentUrl = startUrl;
  for (let hop = 0; hop <= MAX_UPTIME_CHECK_REDIRECTS; hop++) {
    if (!(await isSafePublicUrl(currentUrl))) {
      throw new Error('Target URL resolves to a non-public address');
    }
    const response = await fetchImpl(currentUrl, { ...init, redirect: 'manual' });
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get('location');
    if (!location) return response;
    if (hop === MAX_UPTIME_CHECK_REDIRECTS) {
      throw new Error('Target URL redirects too many times');
    }
    try {
      currentUrl = new URL(location, currentUrl).toString();
    } catch {
      throw new Error('Target URL has an invalid redirect');
    }
  }
  throw new Error('Target URL redirects too many times');
}

export async function POST(request: NextRequest) {
  logApiRequest(request, { endpoint: 'monitoring.uptime.check' });

  const limited = await rateLimitResponse(
    `monitoring-uptime-check:${getClientIp(request)}`,
    10
  );
  if (limited) return limited;

  if (!isCronAuthorized(request)) {
    const auth = await requireAdmin(request);
    if ('error' in auth) return auth.error;
  }

  const service = createSupabaseServiceClient();
  if (!service) {
    return internalError('Uptime check unavailable: service client not configured');
  }

  try {
    const body = await request.json().catch(() => null);
    const targetUrl =
      typeof body?.target_url === 'string' && body.target_url.trim() !== ''
        ? body.target_url.trim()
        : DEFAULT_UPTIME_TARGET;

    if (!isHttpUrl(targetUrl)) {
      return badRequest('target_url must be an http(s) URL');
    }

    // Overnight B3 (H-6) — a scheme check cannot stop a fetch
    // from reaching a private address: the host must resolve to
    // public IPs only. A private target is a caller error (400),
    // not an outage — it is rejected before any fetch, and the
    // redirect hops are re-validated inside fetchWithSsrfGuard.
    if (!(await isSafePublicUrl(targetUrl))) {
      return badRequest('target_url must resolve to a public address');
    }

    const result = await runUptimeCheck(targetUrl, fetchWithSsrfGuard);

    const { data, error } = await service
      .from('uptime_checks')
      .insert({
        target_url: targetUrl,
        status_code: result.statusCode,
        ok: result.ok,
        response_ms: result.responseMs,
        error: result.error,
        source: 'in-app',
      })
      .select('id, checked_at, ok')
      .single();

    if (error) {
      // Most likely the migration has not been run yet.
      return serviceUnavailable(
        'Uptime check ran but could not be recorded (migration 032 may not be run yet)'
      );
    }

    // Cycle 4 (M-116) — auto-promote to an incident after two
    // consecutive failed checks for this target. Best-effort:
    // a promotion failure never fails the check response (the
    // failed check row above is the evidence; the incident is a
    // convenience), and a passing check never promotes.
    let incident: { promoted: boolean; incidentId: string | null } = {
      promoted: false,
      incidentId: null,
    };
    if (!result.ok) {
      incident = await maybeAutoPromoteUptimeIncident(service, targetUrl);
    }

    return apiSuccess({
      ...data,
      target_url: targetUrl,
      status_code: result.statusCode,
      incidentCreated: incident.promoted,
      incidentId: incident.incidentId,
    });
  } catch (err) {
    logApiError(err, { request, route: 'monitoring.uptime.check', status: 500 });
    return internalError('Uptime check failed');
  }
}
