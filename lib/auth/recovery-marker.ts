/**
 * Server-issued password-recovery authorization marker (Task 8 — F1 / M-12 / SV-10).
 *
 * The vulnerability this closes: the old recovery gate
 * (`getRecoverySessionState` in lib/auth/recovery-session.ts) treated ANY
 * authenticated session as a valid recovery session, so an ordinary
 * signed-in user could open /auth/recovery?type=recovery and reset the
 * account password with no further proof.
 *
 * The marker is the proof that THIS browser completed a genuine
 * password-recovery exchange for THIS user, in THIS session:
 *
 *   - Issued ONLY by the server callback route (app/auth/callback/route.ts),
 *     after `exchangeCodeForSession` succeeds AND `getUser()` verifies the
 *     session. It is never issued for an ordinary sign-in.
 *   - HMAC-SHA256 signed with a dedicated server secret
 *     (`RECOVERY_MARKER_SECRET`, min 32 chars). No secret → no marker is
 *     ever issued and no marker ever verifies (fail-closed). The secret is
 *     read lazily from `process.env` at call time (not via lib/config/env,
 *     which evaluates at import time) so a missing secret fails the
 *     recovery flow only — never the whole app at boot.
 *   - Bound to the user (`sub`), to the session (`sid`, the Supabase JWT
 *     `session_id` claim), and to the user's `updated_at` at issuance
 *     (`uat`). A marker for another user, another session, or an ordinary
 *     session is rejected.
 *   - Short-lived: 15 minutes (`exp`). Expired markers are rejected.
 *   - Single-use, enforced WITHOUT server-side state: GoTrue bumps the
 *     user's `updated_at` on every password update (verified against the
 *     GoTrue source — gobuffalo/pop `Connection.Update` calls
 *     `setUpdatedAt(now)` unconditionally, and GoTrue deliberately does
 *     not exclude `updated_at` from the update). After the password
 *     changes, the marker's recorded `uat` no longer matches the live
 *     `updated_at`, so any replay — by the same session, another session,
 *     or a copied cookie — is rejected as `stale`. The marker cookie is
 *     also cleared on success, but that is hygiene only; the `uat`
 *     binding is the enforcement. (A concurrent double-submit inside the
 *     same millisecond window could both verify before either update;
 *     that requires the attacker to already hold the marker, and gains
 *     nothing beyond the first use. See the final report.)
 *   - Transport: an httpOnly cookie (`sb-recovery-auth`, `secure` in
 *     production, `sameSite: lax`, `path: /`, `maxAge: 900`). It is never
 *     stored in localStorage/sessionStorage, never put in a URL, and
 *     never written to a log or an error message (only the rejection
 *     `reason` is logged, never the token).
 *
 * What this is NOT: the marker is not a session, not a password, and not
 * a substitute for the recovery email link — the link's PKCE code is still
 * the single-use exchange that creates the session. The marker only
 * proves the exchange happened, for this user, in this session, recently.
 *
 * `amr` is deliberately NOT used: GoTrue's JWT `amr` is `recovery` for a
 * PKCE recovery session but `otp` for an implicit recovery session —
 * indistinguishable from a magic-link sign-in — so it is not a reliable
 * recovery proof across flows (verified against the GoTrue source).
 *
 * Server-only module: uses node:crypto. Never import it from client code.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Name of the httpOnly cookie that carries the marker. */
export const RECOVERY_MARKER_COOKIE = 'sb-recovery-auth';

/** Marker lifetime: 15 minutes, in milliseconds and seconds. */
export const RECOVERY_MARKER_TTL_MS = 15 * 60 * 1000;
export const RECOVERY_MARKER_TTL_SECONDS = 15 * 60;

/** Minimum length for the signing secret (same bar as CRON_SECRET). */
export const RECOVERY_MARKER_MIN_SECRET_LENGTH = 32;

export type RecoveryMarkerReason =
  | 'missing'
  | 'malformed'
  | 'bad-signature'
  | 'expired'
  | 'user-mismatch'
  | 'session-mismatch'
  | 'stale';

export type RecoveryMarkerVerification =
  | { valid: true }
  | { valid: false; reason: RecoveryMarkerReason };

export interface RecoveryMarkerClaims {
  /** Authenticated user id the marker was issued for. */
  userId: string;
  /** Supabase JWT `session_id` the marker was issued for. */
  sessionId: string;
  /** User's `updated_at` (ISO string) at issuance — the single-use binding. */
  updatedAt: string;
}

/** Wire format of the marker payload (short field names keep the cookie small). */
interface RecoveryMarkerPayload {
  v: 1;
  /** User id. */
  sub: string;
  /** Session id. */
  sid: string;
  /** User's updated_at at issuance. */
  uat: string;
  iat: number;
  exp: number;
}

function base64urlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function base64urlDecode(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

/**
 * The dedicated signing secret. Returns null when it is missing or too
 * short — callers MUST fail closed (no issuance, no verification) in that
 * case. The value is never logged.
 */
export function getRecoveryMarkerSecret(): string | null {
  const secret = process.env.RECOVERY_MARKER_SECRET;
  if (!secret || secret.length < RECOVERY_MARKER_MIN_SECRET_LENGTH) return null;
  return secret;
}

/**
 * Issue a marker for a user/session that just completed a recovery
 * exchange. `nowMs` is injectable for tests; production callers omit it.
 */
export function issueRecoveryMarker(
  secret: string,
  claims: RecoveryMarkerClaims,
  nowMs: number = Date.now()
): string {
  const payload: RecoveryMarkerPayload = {
    v: 1,
    sub: claims.userId,
    sid: claims.sessionId,
    uat: claims.updatedAt,
    iat: Math.floor(nowMs / 1000),
    exp: Math.floor(nowMs / 1000) + RECOVERY_MARKER_TTL_SECONDS,
  };
  const encoded = base64urlEncode(JSON.stringify(payload));
  const signature = createHmac('sha256', secret).update(encoded).digest();
  return `${encoded}.${base64urlEncode(signature)}`;
}

/**
 * Verify a marker against the CURRENT live user/session state. `expected`
 * must come from a server-validated `getUser()` (+ the session's JWT
 * `session_id`) at verification time — never from client input. The
 * `updatedAt` comparison is what makes the marker single-use: after the
 * password changes, the live `updated_at` no longer matches the marker's
 * recorded value and the marker is `stale`.
 */
export function verifyRecoveryMarker(
  secret: string,
  token: string | null | undefined,
  expected: RecoveryMarkerClaims,
  nowMs: number = Date.now()
): RecoveryMarkerVerification {
  if (!token) return { valid: false, reason: 'missing' };
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'malformed' };
  }
  const [encoded, signatureEncoded] = parts as [string, string];
  const expectedSignature = createHmac('sha256', secret).update(encoded).digest();
  let presentedSignature: Buffer;
  try {
    presentedSignature = base64urlDecode(signatureEncoded);
  } catch {
    return { valid: false, reason: 'malformed' };
  }
  if (
    presentedSignature.length !== expectedSignature.length ||
    !timingSafeEqual(presentedSignature, expectedSignature)
  ) {
    return { valid: false, reason: 'bad-signature' };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(base64urlDecode(encoded).toString('utf8')) as unknown;
  } catch {
    return { valid: false, reason: 'malformed' };
  }
  if (
    typeof payload !== 'object' ||
    payload === null ||
    (payload as RecoveryMarkerPayload).v !== 1 ||
    typeof (payload as RecoveryMarkerPayload).sub !== 'string' ||
    typeof (payload as RecoveryMarkerPayload).sid !== 'string' ||
    typeof (payload as RecoveryMarkerPayload).uat !== 'string' ||
    typeof (payload as RecoveryMarkerPayload).exp !== 'number'
  ) {
    return { valid: false, reason: 'malformed' };
  }
  const parsed = payload as RecoveryMarkerPayload;
  if (parsed.exp * 1000 <= nowMs) return { valid: false, reason: 'expired' };
  if (parsed.sub !== expected.userId) return { valid: false, reason: 'user-mismatch' };
  if (parsed.sid !== expected.sessionId) return { valid: false, reason: 'session-mismatch' };
  if (parsed.uat !== expected.updatedAt) return { valid: false, reason: 'stale' };
  return { valid: true };
}

/**
 * Read the `session_id` claim out of a Supabase access-token JWT. The
 * payload is decoded, NOT signature-verified — safe here only because the
 * caller has already validated the session server-side via `getUser()`
 * (the token came from the server-established session). Returns null when
 * the token is not a JWT or carries no `session_id`.
 */
export function decodeAccessTokenSessionId(accessToken: string | null | undefined): string | null {
  if (!accessToken) return null;
  const segments = accessToken.split('.');
  if (segments.length !== 3 || !segments[1]) return null;
  try {
    const payload = JSON.parse(
      base64urlDecode(segments[1]).toString('utf8')
    ) as { session_id?: unknown };
    return typeof payload.session_id === 'string' && payload.session_id.length > 0
      ? payload.session_id
      : null;
  } catch {
    return null;
  }
}

/** Cookie attributes for setting the marker (httpOnly, never JS-readable). */
export function recoveryMarkerCookieOptions(): {
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'lax';
  path: string;
  maxAge: number;
} {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: RECOVERY_MARKER_TTL_SECONDS,
  };
}

/** Cookie attributes for clearing the marker (same scope, expired). */
export function clearRecoveryMarkerCookieOptions(): {
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'lax';
  path: string;
  maxAge: number;
} {
  return { ...recoveryMarkerCookieOptions(), maxAge: 0 };
}

// ---------------------------------------------------------------------------
// Server-side authorization check (shared by the authorization GET and the
// complete POST). The Supabase client is passed in so the check is
// testable with a fake client; the marker token is passed in so the
// caller controls where it comes from (always the httpOnly cookie).
// ---------------------------------------------------------------------------

/** Minimal shape of the Supabase server client this check needs. */
export interface RecoveryAuthClient {
  auth: {
    getUser: () => Promise<{
      data: { user: { id: string; updated_at?: string } | null };
      error: unknown;
    }>;
    getSession: () => Promise<{
      data: { session: { access_token: string } | null };
      error: unknown;
    }>;
  };
}

export type RecoveryAuthorization =
  | {
      authorized: true;
      userId: string;
      sessionId: string;
      updatedAt: string;
    }
  | {
      authorized: false;
      reason: RecoveryMarkerReason | 'no-session' | 'no-marker-secret' | 'no-session-id' | 'no-updated-at';
    };

/**
 * Verify that the caller holds a live recovery authorization: a valid
 * session (server-validated via getUser), a readable session id, a
 * present updated_at, a configured signing secret, and a marker that
 * verifies against all three. The `reason` is for server logs only —
 * callers must return a generic message to the client, never the reason
 * and never the token.
 */
export async function verifyRecoveryAuthorization(
  supabase: RecoveryAuthClient,
  markerToken: string | null | undefined
): Promise<RecoveryAuthorization> {
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  if (userError || !user) return { authorized: false, reason: 'no-session' };
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const sessionId = decodeAccessTokenSessionId(session?.access_token);
  if (!sessionId) return { authorized: false, reason: 'no-session-id' };
  if (!user.updated_at) return { authorized: false, reason: 'no-updated-at' };
  const secret = getRecoveryMarkerSecret();
  if (!secret) return { authorized: false, reason: 'no-marker-secret' };
  const verification = verifyRecoveryMarker(secret, markerToken, {
    userId: user.id,
    sessionId,
    updatedAt: user.updated_at,
  });
  if (!verification.valid) return { authorized: false, reason: verification.reason };
  return {
    authorized: true,
    userId: user.id,
    sessionId,
    updatedAt: user.updated_at,
  };
}
