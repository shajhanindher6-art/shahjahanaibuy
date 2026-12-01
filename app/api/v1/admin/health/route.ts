/**
 * API v1 admin deep health check (Cycle 4, M-06).
 * GET /api/v1/admin/health — admin only (requireAdmin).
 *
 * The deep check (DB + auth + Stripe, services/health.ts
 * checkHealth) used to be the public GET /api/v1/health, where
 * its anonymous auth.getUser() call always read auth as down
 * and the route returned 503 to UptimeRobot while the app was
 * serving. The public endpoint is now the shallow liveness
 * probe; this route keeps the deep check behind admin auth, with
 * the old contract: 200 healthy, 503 degraded/unhealthy.
 */

import type { NextRequest } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { apiSuccess, internalError, serviceUnavailable } from '@/lib/api/responses';
import {
  logApiRequest,
  rateLimitResponse,
  getClientIp,
  requireAdmin,
} from '@/lib/api/middleware';
import { logger } from '@/lib/config/logger';
import { checkHealth } from '@/services/health';

import { logApiError } from '@/lib/api/error-logging';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    logApiRequest(request, { endpoint: 'admin.health' });
    const limited = await rateLimitResponse(`admin-health:${getClientIp(request)}`, 60);
    if (limited) return limited;

    const auth = await requireAdmin(request);
    if ('error' in auth) return auth.error;

    const supabase = await createSupabaseServerClient();
    const health = await checkHealth(supabase);

    if (health.status === 'unhealthy') {
      return serviceUnavailable('Service is unhealthy');
    }

    return apiSuccess(health, health.status === 'healthy' ? 200 : 503);
  } catch (err) {
    logApiError(err, { request, route: 'admin.health', status: 500 });
    logger.error('admin.health: unexpected error', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    return internalError('Health check failed');
  }
}
