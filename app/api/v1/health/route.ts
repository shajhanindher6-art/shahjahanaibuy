/**
 * API v1 health check endpoint — SHALLOW liveness probe (Cycle 4, M-06).
 * GET /api/v1/health — 200 when the app serves, with a DB ping in the
 * body. No auth-user check: the old deep check called
 * supabase.auth.getUser() with no session, which returns user:null
 * without throwing, so anonymous callers (UptimeRobot included)
 * always read auth as down and the route returned 503 while the
 * app was fine. The deep check (DB + auth + Stripe) moved to the
 * admin-only GET /api/v1/admin/health.
 *
 * Monitors must read the body, not just the status: a 200 with
 * checks.database.status 'down' means the app serves but the
 * database is unreachable.
 */

import type { NextRequest } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { apiSuccess, internalError } from '@/lib/api/responses';
import { logApiRequest, rateLimitResponse, getClientIp } from '@/lib/api/middleware';
import { logger } from '@/lib/config/logger';
import { checkShallowHealth } from '@/services/health';

import { logApiError } from '@/lib/api/error-logging';
export async function GET(request: NextRequest) {
  // Section 19, item 96: a throw used to yield an unlogged Next 500.
  // The whole handler is wrapped so failures return the generic
  // error envelope instead.
  try {
    logApiRequest(request, { endpoint: 'health' });
    // Rate limit: 300 requests/min per IP (see docs/rate-limits.md).
    const limited = await rateLimitResponse(`health:${getClientIp(request)}`, 300);
    if (limited) return limited;

    const supabase = await createSupabaseServerClient();
    const health = await checkShallowHealth(supabase);

    // Liveness, not readiness: 200 whenever the probe itself ran.
    // A down database is 'degraded' in the body, never a 503 —
    // UptimeRobot watches this endpoint for "the app serves".
    return apiSuccess(health, 200);
  } catch (err) {
    logApiError(err, { request, route: 'health', status: 500 });
    logger.error('health: unexpected error', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    return internalError('Health check failed');
  }
}
