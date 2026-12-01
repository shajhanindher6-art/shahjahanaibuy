'use client';

/**
 * Authentication context provider.
 * Manages Supabase auth state, profile data, and role-based access.
 */

import { createContext, useContext, useEffect, useState, useCallback, type ReactNode } from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';
import { getProfile } from '@/services/profiles';
import { runGuestMerge } from '@/lib/guest-merge';
import {
  peekPendingReferralCode,
  clearPendingReferralCode,
  submitReferralAttribution,
} from '@/lib/referral';
import { mapSignUpErrorMessage } from '@/lib/auth/error-messages';
import { readCaptchaToken } from '@/lib/auth/captcha-client';
import { isSafeRedirectPath } from '@/lib/utils/safe-redirect';
import { mapAuthError } from './auth-errors';
import type { AuthContextValue, AuthResult } from '@/types/auth';
import type { Profile, UserRole } from '@/types';

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

/**
 * Section 18, item 57 — every auth failure goes through the
 * friendly mapper: no raw Supabase text ever leaves the provider.
 * `fallback` is the generic message used when nothing matches.
 */
function authFailure(error: unknown, fallback: string): AuthResult {
  const mapped = mapAuthError(
    error as { code?: string; message?: string } | string | null | undefined,
    fallback
  );
  return { success: false, error: mapped.message, errorCode: mapped.code };
}


export function AuthProvider({ children }: { children: ReactNode }) {
  const supabase = getSupabaseBrowserClient();
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const fetchProfile = useCallback(async (userId: string) => {
    try {
      const p = await getProfile(supabase, userId);
      setProfile(p);
    } catch {
      setProfile(null);
    }
  }, [supabase]);

  useEffect(() => {
    let mounted = true;
    let initialSessionChecked = false;

    // First, check the existing session synchronously from localStorage/cookie.
    // This resolves immediately (no network round-trip) and sets the user
    // state before any navigation happens.
    supabase.auth.getSession().then(({ data: { session } }: { data: { session: Session | null } }) => {
      if (!mounted) return;
      initialSessionChecked = true;
      setUser(session?.user ?? null);
      if (session?.user) {
        // Section 12, Chunk B — guest → signed-in merge: a returning
        // session (or an OAuth callback that already exchanged the
        // code) still carries any guest saves left on this device.
        // runGuestMerge is a no-op when the guest stores are empty
        // and re-reads server state first, so a retry after a
        // failed merge is safe.
        void runGuestMerge();
        fetchProfile(session.user.id).finally(() => mounted && setIsLoading(false));
      } else {
        setIsLoading(false);
      }
    });

    // Listen for auth state changes (sign-in, sign-out, token refresh).
    // The critical fix: do NOT set isLoading=false here on the INITIAL event.
    // onAuthStateChange fires an INITIAL_SESSION event on mount, which races
    // with getSession() above. If it fires with no session before getSession
    // resolves, it would prematurely set isLoading=false with user=null,
    // causing ProtectedRoute to redirect to /sign-in even when the user is
    // actually authenticated.
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      (event: string, session: Session | null) => {
        if (!mounted) return;

        // Skip the initial INITIAL_SESSION event — getSession() handles that.
        if (event === 'INITIAL_SESSION' && !initialSessionChecked) return;

        (async () => {
          setUser(session?.user ?? null);
          if (session?.user) {
            // Section 12, Chunk B — guest → signed-in merge: SIGNED_IN
            // is the single funnel for a fresh password sign-in and
            // for the Google OAuth code exchange landing on
            // /auth/callback, so the merge runs once here for both.
            // Fire-and-forget on purpose: the merge must never block
            // sign-in, and it never throws. TOKEN_REFRESHED is
            // deliberately excluded — a refresh is not a sign-in.
            if (event === 'SIGNED_IN') {
              void runGuestMerge();
              // Repair Agent C (D3) — referral attribution, moved
              // here from the deleted app/auth/callback/page.tsx.
              // Section 15, B13 — a signup that needed email
              // confirmation had no session on the sign-up page,
              // so its `?ref=` code is still stored from there.
              // Attribute it now that the user is signed in, and
              // likewise for a Google sign-up, whose session only
              // exists after the OAuth exchange. Fire-and-forget
              // and idempotent: attribution only ever writes when
              // profiles.referred_by is still NULL and no
              // referral_signups row exists, so a returning user
              // signing in again changes nothing. A failed attempt
              // keeps the code stored for the next sign-in.
              const code = peekPendingReferralCode();
              if (code) {
                void submitReferralAttribution(code).then((outcome) => {
                  if (outcome !== 'retry') clearPendingReferralCode();
                });
              }
            }
            await fetchProfile(session.user.id);
          } else {
            setProfile(null);
          }
          setIsLoading(false);
        })();
      }
    );

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, [supabase, fetchProfile]);

  const signIn = useCallback(
    async (email: string, password: string): Promise<AuthResult> => {
      // Section 21–25, Stage J, J-P1-1 — sign-in goes through the
      // rate-limited server proxy (/api/v1/auth/sign-in, 5/min/IP)
      // instead of browser → Supabase directly. The proxy sets the
      // session cookies server-side; the browser client re-reads
      // the session with getSession() after a proxy success
      // (Repair Agent A, A4 — the proxy returns no tokens any
      // more, so there is nothing to setSession() with). The flow
      // continues exactly as before (profile fetch, guest merge via
      // the SIGNED_IN listener). A 429/401 from the proxy is
      // honoured, never bypassed. Only a network failure reaching
      // the proxy falls back to the direct call, so a proxy outage
      // cannot lock every user out of sign-in.
      const captchaToken = readCaptchaToken();
      try {
        let res: Response;
        try {
          res = await fetch('/api/v1/auth/sign-in', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email,
              password,
              ...(captchaToken ? { captchaToken } : {}),
            }),
          });
        } catch {
          const { data, error } = await supabase.auth.signInWithPassword({ email, password });
          if (error) return authFailure(error, 'Failed to sign in. Check your connection and try again.');
          if (data.user) {
            setUser(data.user);
            await fetchProfile(data.user.id);
          }
          return { success: true };
        }
        const payload = (await res.json().catch(() => null)) as {
          success?: boolean;
          data?: {
            user?: { id?: string | null; email?: string | null };
          } | null;
          error?: { message?: string; code?: string };
        } | null;
        if (!res.ok || !payload?.success) {
          // Repair Agent A (A3): the proxy answers an unconfirmed
          // email with the distinct code EMAIL_NOT_CONFIRMED and
          // the same generic wording as any other failure — map
          // it to the email-not-confirmed code/message so the
          // sign-in page can offer its resend link. Only reachable
          // with a correct password, so nothing is enumerated.
          if (payload?.error?.code === 'EMAIL_NOT_CONFIRMED') {
            return authFailure(
              { code: 'email_not_confirmed', message: 'Email not confirmed' },
              'Failed to sign in. Check your connection and try again.'
            );
          }
          return authFailure(
            payload?.error?.message ?? 'Invalid email or password.',
            'Failed to sign in. Check your connection and try again.'
          );
        }
        // Repair Agent A (A4): no tokens come back from the proxy
        // any more — re-read the session the proxy set via cookies.
        // (This is the no-token fallback pattern that already lived
        // below; it is now the only path.)
        const { data: sessionData } = await supabase.auth.getSession();
        if (sessionData.session?.user) {
          setUser(sessionData.session.user);
          await fetchProfile(sessionData.session.user.id);
        }
        // No readable session yet (cookies still landing): the
        // SIGNED_IN listener picks the session up when it arrives.
        return { success: true };
      } catch (err) {
        return authFailure(err, 'Failed to sign in. Check your connection and try again.');
      }
    },
    [supabase, fetchProfile]
  );

  const signUp = useCallback(
    async (email: string, password: string, fullName?: string): Promise<AuthResult> => {
      // Section 21–25, Stage J, J-P1-1 — same proxy pattern as
      // signIn: /api/v1/auth/sign-up (5/min/IP, anti-enumeration —
      // an existing email gets the same success shape as a fresh
      // one). Response shapes are unchanged, so the sign-up page
      // branches exactly as before. Repair Agent A (A4): the proxy
      // returns no tokens any more — a successful sign-up re-reads
      // the session with getSession() instead of setSession().
      const captchaToken = readCaptchaToken();
      try {
        let res: Response;
        try {
          res = await fetch('/api/v1/auth/sign-up', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email,
              password,
              ...(fullName !== undefined ? { fullName } : {}),
              ...(captchaToken ? { captchaToken } : {}),
            }),
          });
        } catch {
          // Proxy unreachable — direct fallback (see signIn).
          const { data, error } = await supabase.auth.signUp({
            email,
            password,
            options: {
              data: { full_name: fullName ?? '' },
              // Repair Agent A (A10): the proxy path sends
              // emailRedirectTo (see the sign-up route); the
              // fallback used to omit it, so a confirmation link
              // from the fallback path landed on Supabase's
              // default redirect instead of /auth/callback. The
              // fallback itself stays (owner decision).
              emailRedirectTo: `${window.location.origin}/auth/callback`,
            },
          });
          if (error) {
            const generic = mapSignUpErrorMessage(error.message);
            if (generic) return { success: true, error: generic };
            return authFailure(error, 'Failed to create your account. Check your connection and try again.');
          }
          if (!data.session) {
            return {
              success: true,
              error: 'Account created! Check your email to confirm your account.',
            };
          }
          if (data.user) {
            setUser(data.user);
            await fetchProfile(data.user.id);
          }
          return { success: true };
        }
        const payload = (await res.json().catch(() => null)) as {
          success?: boolean;
          data?: {
            user?: { id?: string | null; email?: string | null };
            message?: string;
          } | null;
          error?: { message?: string };
        } | null;
        if (!res.ok || !payload?.success) {
          // Section 18, Phase 2, item 5 (audit §1 #55): Supabase
          // returns "User already registered" for an existing email,
          // which would let an attacker enumerate registered emails.
          // That error is mapped to the same generic "check your
          // email" wording a fresh sign-up shows, reported as a
          // success-with-message — indistinguishable from a new
          // account creation. This runs before the generic
          // authFailure mapper: the point is not just friendly copy,
          // but the success shape itself.
          const generic = mapSignUpErrorMessage(payload?.error?.message ?? '');
          if (generic) return { success: true, error: generic };
          return authFailure(
            payload?.error?.message ?? 'Failed to create your account.',
            'Failed to create your account. Check your connection and try again.'
          );
        }
        if (payload.data?.message) {
          return { success: true, error: payload.data.message };
        }
        // Repair Agent A (A4): no tokens come back from the proxy
        // any more — re-read the session the proxy set via cookies.
        // No readable session means the account needs email
        // confirmation (same message as before).
        const { data: sessionData } = await supabase.auth.getSession();
        if (sessionData.session?.user) {
          setUser(sessionData.session.user);
          await fetchProfile(sessionData.session.user.id);
          return { success: true };
        }
        return {
          success: true,
          error: 'Account created! Check your email to confirm your account.',
        };
      } catch (err) {
        return authFailure(err, 'Failed to create your account. Check your connection and try again.');
      }
    },
    [supabase, fetchProfile]
  );

  const signInWithGoogle = useCallback(async (redirectTo?: string): Promise<AuthResult> => {
    try {
      // Instant signup: a ?redirect= on the sign-in page used to be
      // lost through the Google flow (the callback defaulted to
      // /dashboard), so a user who hit a protected page, signed in
      // with Google, and landed on /dashboard instead of where they
      // were going. Carry a validated same-origin path through as
      // the callback's ?next= (isSafeRedirectPath rejects absolute
      // URLs, protocol-relative URLs and control characters — an
      // unvalidated value here would be an open redirect). No
      // redirect (or an unsafe one) keeps the old default.
      const next = redirectTo && isSafeRedirectPath(redirectTo) ? redirectTo : null;
      const redirectToUrl =
        `${window.location.origin}/auth/callback` +
        (next ? `?next=${encodeURIComponent(next)}` : '');
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: redirectToUrl },
      });
      if (error) return authFailure(error, 'Google Sign-In is not available. Please use email/password.');
      return { success: true };
    } catch (err) {
      return authFailure(err, 'Google Sign-In is not available. Please use email/password.');
    }
  }, [supabase]);

  // Repair Agent A (A6): signOut used to ignore the { error }
  // from Supabase and clear local state unconditionally, so a
  // failed sign-out looked successful. The error is now checked
  // and returned; local state is cleared only on success. The
  // dashboard sidebar checks the result and shows its existing
  // signOutError UI on failure.
  //
  // Task 10 (F4): the try/catch makes the AuthResult contract
  // total — signOut() never throws. A network or server error is
  // RETURNED as { error } by @supabase/auth-js (verified in the
  // installed 2.118.0: GoTrueAdminApi.signOut returns { error }
  // for any AuthError, including AuthRetryableFetchError on a
  // network failure, and re-throws only non-AuthErrors), so the
  // { error } branch above already covers the normal failure
  // modes. The catch below covers the remaining case — an
  // unexpected exception (storage/lock) — so no caller can see
  // an unhandled rejection instead of an AuthResult.
  const signOut = useCallback(async (): Promise<AuthResult> => {
    try {
      const { error } = await supabase.auth.signOut();
      if (error) {
        return authFailure(
          error,
          "We couldn't sign you out. Check your connection and try again."
        );
      }
    } catch (err) {
      return authFailure(
        err,
        "We couldn't sign you out. Check your connection and try again."
      );
    }
    setProfile(null);
    setUser(null);
    return { success: true };
  }, [supabase]);

  const resetPassword = useCallback(
    async (email: string): Promise<AuthResult> => {
      try {
        const { error } = await supabase.auth.resetPasswordForEmail(email, {
          redirectTo: `${window.location.origin}/auth/callback?type=recovery`,
        });
        if (error) return authFailure(error, 'Failed to send the reset email. Check your connection and try again.');
        return { success: true };
      } catch (err) {
        return authFailure(err, 'Failed to send the reset email. Check your connection and try again.');
      }
    },
    [supabase]
  );

  // Task 8 (F1 / M-12): there is deliberately NO client-side
  // updatePassword here any more. The old one called
  // `supabase.auth.updateUser({ password })` directly, so any code
  // with a session could change the account password — the recovery
  // page was its only caller and now goes through the server route
  // POST /api/v1/auth/recovery/complete, which verifies the
  // server-issued recovery marker first. Removing this function
  // eliminates the unguarded client-side password-update path
  // entirely; do not re-add it.
  const resendVerification = useCallback(
    async (email: string): Promise<AuthResult> => {
      // Repair Agent A (A5): resend goes through the rate-limited
      // server proxy (/api/v1/auth/resend, 5/min/IP) instead of
      // browser → Supabase directly. The proxy always answers the
      // same generic success (anti-enumeration), so a 429 is the
      // only distinguishing failure the client surfaces. Only a
      // network failure reaching the proxy falls back to the direct
      // call (same pattern as signIn/signUp). The client-side 60s
      // cooldown stays as well.
      try {
        let res: Response;
        try {
          res = await fetch('/api/v1/auth/resend', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email }),
          });
        } catch {
          const { error } = await supabase.auth.resend({
            type: 'signup',
            email,
          });
          if (error) return authFailure(error, 'Failed to resend the verification email. Check your connection and try again.');
          return { success: true };
        }
        if (res.status === 429) {
          return authFailure(
            'Too many requests. Please wait a minute and try again.',
            'Failed to resend the verification email. Check your connection and try again.'
          );
        }
        if (!res.ok) {
          return authFailure(
            'Failed to resend the verification email. Check your connection and try again.',
            'Failed to resend the verification email. Check your connection and try again.'
          );
        }
        return { success: true };
      } catch (err) {
        return authFailure(err, 'Failed to resend the verification email. Check your connection and try again.');
      }
    },
    [supabase]
  );

  const refreshProfile = useCallback(async (): Promise<void> => {
    if (user) {
      await fetchProfile(user.id);
    }
  }, [user, fetchProfile]);

  const role: UserRole = profile?.role ?? 'guest';

  const value: AuthContextValue = {
    user,
    profile,
    role,
    isLoading,
    isAuthenticated: Boolean(user),
    signIn,
    signUp,
    signInWithGoogle,
    signOut,
    resetPassword,
    resendVerification,
    refreshProfile,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
