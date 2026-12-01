/**
 * Auth-callback view derivation — Repair Agent A (A2), pruned by
 * Repair Agent C (D5).
 *
 * Only the helper the new app/auth/recovery/page.tsx still needs
 * survives here: isExpiredRecoveryLink. The two helpers that
 * served only the deleted app/auth/callback/page.tsx —
 * isCallbackOAuthError and getNonRecoveryCallbackState — were
 * removed with that page: the server route
 * app/auth/callback/route.ts now owns OAuth errors (it redirects
 * failures to /sign-in?error=oauth) and the OAuth success view
 * (users go straight to /dashboard), so nothing else imports
 * them. Verified by grep before pruning: the only importers were
 * the deleted page and its tests.
 */

/** Expired/invalid recovery links get the expired-link view, not Google copy. */
export function isExpiredRecoveryLink(
  type: string | null | undefined,
  errorCode: string | null | undefined
): boolean {
  return type === 'recovery' && errorCode === 'otp_expired';
}
