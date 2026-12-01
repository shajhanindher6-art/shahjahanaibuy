/**
 * Password-reset link validity — Section 18, Phase 2, item 4
 * (audit §1 #54).
 *
 * Finding: `/auth/callback` showed the reset form for any
 * `?type=recovery` without checking a recovery session exists,
 * so an expired/invalid link only surfaced as the generic
 * "Failed to reset password" from `updateUser`.
 *
 * Fix: the callback page checks the recovery session (via the
 * AuthProvider's user/isLoading — Supabase exchanges the link's
 * token into a session on load) before showing the form. No
 * valid session → the expired-link message below + a link to
 * /forgot-password, instead of a form that can only fail.
 *
 * TASK 8 (F1 / M-12) — DEPRECATED as an authorization check: this
 * function treats ANY authenticated user as a valid recovery session,
 * which is exactly the vulnerability (an ordinary signed-in session
 * could open the reset form). The recovery page no longer uses it.
 * Recovery authorization is now the server-issued marker in
 * lib/auth/recovery-marker.ts, verified by the server routes
 * (GET /api/v1/auth/recovery/authorization and POST
 * /api/v1/auth/recovery/complete). This function is kept only so the
 * existing unit tests for the pure state derivation keep passing; do
 * NOT use it to gate anything.
 */

/** Shown when a recovery link has expired or is invalid. */
export const RECOVERY_LINK_EXPIRED_MESSAGE =
  'This reset link has expired or is invalid — request a new one';

export type RecoverySessionState = 'loading' | 'valid' | 'expired';

/**
 * Pure state derivation (tested): while auth is still loading
 * the session cannot be judged; afterwards a user means the
 * recovery session exists, and no user means the link is
 * expired/invalid (or was never a recovery link).
 *
 * @deprecated Task 8 (F1 / M-12): this is NOT a recovery
 * authorization check — it accepts any authenticated session.
 * Do not use it to gate the reset form or any password change.
 * Kept for the existing unit tests only.
 */
export function getRecoverySessionState(args: {
  isLoading: boolean;
  user: { id: string } | null | undefined;
}): RecoverySessionState {
  if (args.isLoading) return 'loading';
  return args.user ? 'valid' : 'expired';
}
