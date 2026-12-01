/**
 * POST /api/v1/auth/recovery/complete — Task 8 (F1 / M-12 + session revocation).
 *
 * The ONLY way to set a password from a recovery flow. The client calls
 * this instead of Supabase's `updateUser` directly, so the password update
 * happens only after the server has verified a live recovery marker.
 *
 * Flow:
 * 1. CSRF Origin check + rate limit (5/min/IP) + Zod body validation.
 * 2. Verify the recovery marker (httpOnly cookie, server-side). No valid
 *    marker → 401 with a generic message. The marker is NOT consumed yet.
 * 3. `updateUser({ password })` via the server client. Failure → an
 *    error response; the marker is NOT cleared and the password is
 *    unchanged, so the authorization is not treated as completed and the
 *    user can retry within the marker's window.
 * 4. On success, re-fetch the user: GoTrue bumps `updated_at` on a
 *    password update, which is what makes the marker single-use (any
 *    replay is `stale`). If the new `updated_at` is unchanged — the bump
 *    did not happen, a server behaviour change — escalate to a GLOBAL
 *    sign-out (all sessions, including this one) so the marker, bound to
 *    the now-dead session, cannot be replayed, and tell the client to go
 *    to /sign-in.
 * 5. Otherwise revoke OTHER sessions (`signOut({ scope: 'others' })`).
 *    If that fails, the password WAS changed but cleanup failed: return
 *    an honest partial success (`passwordChanged: true`,
 *    `otherSessionsRevoked: false`) so the page shows a warning instead
 *    of a clean success. Never report a clean success when cleanup failed.
 * 6. Clear the marker cookie (hygiene — the `updated_at` binding is the
 *    enforcement) and return the outcome. No password-changed email is
 *    sent here; that is a separate task needing verified email infra.
 *
 * The marker value is never logged and never returned to the client.
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { apiSuccess, badRequest, internalError, unauthorized } from '@/lib/api/responses';
import { checkCsrfOrigin } from '@/lib/api/csrf';
import { getClientIp, logApiRequest, rateLimitResponse } from '@/lib/api/middleware';
import { validateBody } from '@/lib/api/validation';
import { logger } from '@/lib/config/logger';
import {
  RECOVERY_MARKER_COOKIE,
  clearRecoveryMarkerCookieOptions,
  verifyRecoveryAuthorization,
} from '@/lib/auth/recovery-marker';

const completeSchema = z.object({
  password: z.string().min(8, 'Password must be at least 8 characters long').max(128),
});

const REVOCATION_FAILED_MESSAGE =
  'Your password was changed, but we could not sign out your other sessions. ' +
  'If you do not recognize a device, sign out on your other devices or contact support.';

export async function POST(request: NextRequest) {
  logApiRequest(request, { endpoint: 'auth.recovery.complete' });
  const csrf = checkCsrfOrigin(request);
  if (csrf) return csrf;
  const limited = await rateLimitResponse(`auth.recovery.complete:${getClientIp(request)}`, 5);
  if (limited) return limited;

  const body = await request.json().catch(() => null);
  const validation = validateBody(completeSchema, body ?? {});
  if (!validation.success) {
    const firstError = Object.values(validation.errors).flat()[0];
    return badRequest(firstError ?? 'Invalid request body');
  }
  const { password } = validation.data;

  const supabase = await createSupabaseServerClient();
  const marker = request.cookies.get(RECOVERY_MARKER_COOKIE)?.value ?? null;
  const authorization = await verifyRecoveryAuthorization(supabase, marker);
  if (!authorization.authorized) {
    logger.warn('recovery complete denied', { reason: authorization.reason });
    return unauthorized('This reset link is invalid or has expired. Request a new one.');
  }
  const markerUpdatedAt = authorization.updatedAt;

  const { error: updateError } = await supabase.auth.updateUser({ password });
  if (updateError) {
    // The password did not change and the marker is still valid, so the
    // user can retry — do not clear it and do not report a completion.
    const message = updateError.message ?? '';
    if (/password/i.test(message) && /(weak|short|least|characters)/i.test(message)) {
      return badRequest('Password does not meet the requirements. Choose a stronger password.');
    }
    logger.warn('recovery complete: password update failed', { error: message });
    return internalError('Failed to reset password. Please try again.');
  }

  // Single-use check: the password update must have bumped updated_at.
  // Re-fetch the user; if it did not change, the marker would still
  // verify — escalate to a global sign-out so the bound session dies.
  const {
    data: { user: updatedUser },
  } = await supabase.auth.getUser();
  const updatedAtChanged =
    Boolean(updatedUser?.updated_at) && updatedUser?.updated_at !== markerUpdatedAt;

  let response;
  if (!updatedAtChanged) {
    logger.warn(
      'recovery complete: updated_at did not change after password update — escalating to global sign-out'
    );
    const { error: globalSignOutError } = await supabase.auth.signOut({ scope: 'global' });
    response = apiSuccess({
      passwordChanged: true,
      otherSessionsRevoked: !globalSignOutError,
      signedOutEverywhere: !globalSignOutError,
      redirect: '/sign-in',
      message: globalSignOutError ? REVOCATION_FAILED_MESSAGE : undefined,
    });
    if (globalSignOutError) {
      logger.warn('recovery complete: global sign-out failed after updated_at did not change', {
        error: globalSignOutError.message,
      });
    }
  } else {
    const { error: signOutError } = await supabase.auth.signOut({ scope: 'others' });
    if (signOutError) {
      logger.warn('recovery complete: revoking other sessions failed', {
        error: signOutError.message,
      });
      response = apiSuccess({
        passwordChanged: true,
        otherSessionsRevoked: false,
        signedOutEverywhere: false,
        redirect: null,
        message: REVOCATION_FAILED_MESSAGE,
      });
    } else {
      response = apiSuccess({
        passwordChanged: true,
        otherSessionsRevoked: true,
        signedOutEverywhere: false,
        redirect: '/dashboard',
      });
    }
  }

  // Clear the marker cookie. This is hygiene only — the updated_at
  // binding (or the dead session, in the escalated path) is what makes
  // the marker unusable afterwards.
  response.cookies.set(RECOVERY_MARKER_COOKIE, '', clearRecoveryMarkerCookieOptions());
  return response;
}
