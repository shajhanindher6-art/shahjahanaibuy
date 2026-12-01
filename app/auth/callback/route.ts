/**
 * Server auth-callback route — Repair Agent A (A1).
 *
 * Finding: there was no server callback route, so the client
 * callback page claimed "Authentication successful" without ever
 * verifying a session. This route performs the exchange:
 *
 *   `?code=` → supabase.auth.exchangeCodeForSession(code) →
 *   getUser() to verify → redirect to a validated `next`
 *   (same-origin relative path only, via isSafeRedirectPath),
 *   defaulting to /dashboard.
 *
 * Verification against the installed @supabase/ssr 0.12.7 (done
 * before writing this route — server exchange IS possible):
 * - createServerClient forces flowType: 'pkce'
 *   (dist/main/createServerClient.js).
 * - The PKCE code verifier lives in cookies under
 *   `<storageKey>-code-verifier` (fixed key, written for every
 *   flow) and per-flow `<storageKey>-flow-<flowId>-code-verifier`
 *   plus the `<storageKey>-flows-code-verifier` index
 *   (dist/main/cookies.js; auth-js dist/main/lib/helpers.js
 *   writes the fixed key at flow start, line ~340).
 * - The server storage adapter reads those cookies through the
 *   getAll() we supply (request cookies), and
 *   _exchangeCodeForSession awaits _saveSession + the SIGNED_IN
 *   notify, which awaits applyServerStorage → our setAll() — so
 *   the session cookies land on the redirect response before it
 *   is returned (auth-js dist/main/GoTrueClient.js).
 * - When the callback URL carries a `flow_id`, it is passed
 *   through (slot-only lookup); without one the fixed key is
 *   used (retrievePKCEVerifier fallback).
 *
 * Recovery links (`?type=recovery`) are exchanged the same way,
 * then redirected to /auth/recovery?type=recovery so the recovery
 * page shows the reset form against the now-live session
 * (redirecting those to /dashboard would strand the user with no
 * form). The recovery page keeps its own session gating as the
 * second layer for implicit/hash flows that never hit this route.
 *
 * Failures redirect to /sign-in?error=oauth — a fixed code, never
 * raw Supabase/provider error text.
 */
import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { env } from '@/lib/config/env';
import { isSafeRedirectPath } from '@/lib/utils/safe-redirect';
import { logger } from '@/lib/config/logger';
import {
  RECOVERY_MARKER_COOKIE,
  decodeAccessTokenSessionId,
  getRecoveryMarkerSecret,
  issueRecoveryMarker,
  recoveryMarkerCookieOptions,
} from '@/lib/auth/recovery-marker';

/** Same shape as auth-js's own flow-id validation (8–64 chars). */
function isValidFlowId(value: string | null): value is string {
  return value !== null && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

function signInErrorRedirect(request: NextRequest, code = 'oauth'): NextResponse {
  return NextResponse.redirect(new URL(`/sign-in?error=${code}`, request.url));
}

export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const isRecovery = url.searchParams.get('type') === 'recovery';

  // A provider-side failure (e.g. the user cancelled Google
  // sign-in) arrives as ?error=... with no code to exchange.
  // Instant signup: a cancellation (access_denied, in either the
  // error or the error_code param) gets its own fixed code so the
  // sign-in page can show the cancellation copy instead of the
  // generic OAuth-failure banner — the raw params are never
  // rendered or trusted beyond this exact match.
  if (url.searchParams.get('error')) {
    const cancelled =
      url.searchParams.get('error') === 'access_denied' ||
      url.searchParams.get('error_code') === 'access_denied';
    return signInErrorRedirect(request, cancelled ? 'oauth_cancelled' : 'oauth');
  }
  if (!code) return signInErrorRedirect(request);

  const rawNext = url.searchParams.get('next');
  const next = rawNext && isSafeRedirectPath(rawNext) ? rawNext : '/dashboard';
  const target = isRecovery ? '/auth/recovery?type=recovery' : next;

  // The response is created first so the server client's setAll
  // writes the session cookies onto it (the documented route-
  // handler pattern for @supabase/ssr).
  const response = NextResponse.redirect(new URL(target, request.url));
  const supabase = createServerClient(env.supabaseUrl, env.supabaseAnonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value, options }) =>
          response.cookies.set(name, value, options)
        );
      },
    },
  });

  const flowId = url.searchParams.get('flow_id');
  const { data, error } = await supabase.auth.exchangeCodeForSession(
    code,
    isValidFlowId(flowId) ? { flowId } : undefined
  );
  if (error) return signInErrorRedirect(request);

  // Verify a session actually exists before claiming success —
  // the exchange returning no error is not proof on its own.
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  if (userError || !user) return signInErrorRedirect(request);

  // Recovery authorization (Task 8 — F1/M-12): the exchange above is the
  // ONLY place a genuine recovery session is created, so this route — and
  // only this route — issues the recovery marker. The marker proves this
  // browser completed a recovery exchange for this user, in this session,
  // and it is bound to the user's current `updated_at` so it dies the
  // moment the password changes (single-use). It is set as an httpOnly
  // cookie on the same redirect response that carries the session.
  // Anything missing (secret, session id, updated_at) fails closed: the
  // redirect still happens, but with no marker the recovery page shows
  // the expired-link view instead of the form. The marker value is never
  // logged — only the failure reason.
  if (isRecovery) {
    const secret = getRecoveryMarkerSecret();
    const sessionId = decodeAccessTokenSessionId(data.session?.access_token);
    if (!secret) {
      logger.warn('recovery marker: not issued — RECOVERY_MARKER_SECRET missing or too short');
    } else if (!sessionId) {
      logger.warn('recovery marker: not issued — no session_id in the exchanged session');
    } else if (!user.updated_at) {
      logger.warn('recovery marker: not issued — user has no updated_at');
    } else {
      response.cookies.set(
        RECOVERY_MARKER_COOKIE,
        issueRecoveryMarker(secret, {
          userId: user.id,
          sessionId,
          updatedAt: user.updated_at,
        }),
        recoveryMarkerCookieOptions()
      );
    }
  }

  return response;
}
