/**
 * GET /api/v1/auth/recovery/authorization — Task 8 (F1 / M-12).
 *
 * Answers one question for the recovery page: does THIS browser hold a
 * live recovery authorization (a marker issued by the server callback
 * route after a genuine recovery exchange)? The page shows the reset
 * form only when this returns { authorized: true }; otherwise it shows
 * the expired-link view. An ordinary signed-in session has no marker,
 * so it is rejected here — the old "any user = valid" gate is gone.
 *
 * The client only ever learns a boolean. The rejection reason is logged
 * server-side (never the marker value) and never returned.
 */
import type { NextRequest } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { apiSuccess } from '@/lib/api/responses';
import { getClientIp, logApiRequest, rateLimitResponse } from '@/lib/api/middleware';
import { logger } from '@/lib/config/logger';
import {
  RECOVERY_MARKER_COOKIE,
  verifyRecoveryAuthorization,
} from '@/lib/auth/recovery-marker';

export async function GET(request: NextRequest) {
  logApiRequest(request, { endpoint: 'auth.recovery.authorization' });
  const limited = await rateLimitResponse(
    `auth.recovery.authorization:${getClientIp(request)}`,
    10
  );
  if (limited) return limited;

  const supabase = await createSupabaseServerClient();
  const marker = request.cookies.get(RECOVERY_MARKER_COOKIE)?.value ?? null;
  const authorization = await verifyRecoveryAuthorization(supabase, marker);
  if (!authorization.authorized) {
    // Reason only — never the marker, never to the client.
    logger.warn('recovery authorization denied', { reason: authorization.reason });
    return apiSuccess({ authorized: false });
  }
  return apiSuccess({ authorized: true });
}
