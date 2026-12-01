/**
 * Middleware helper to refresh the Supabase session on each request.
 * Used in `middleware.ts` at the project root.
 */

import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import type { User } from '@supabase/supabase-js';
import { env } from '@/lib/config/env';

// Task 11 (F5): bound on the session verification. The Auth /user
// endpoint normally answers in well under a second; 5 s is
// generous (10x the normal latency) while bounding a hung endpoint
// to a fast, fail-closed failure instead of a stuck request.
const GET_USER_TIMEOUT_MS = 5000;

/**
 * Task 11 (F5): verify the session, fail-closed and total.
 *
 * The old code awaited `supabase.auth.getUser()` bare. Verified
 * against the installed @supabase/auth-js 2.118.0: `_getUser`
 * returns `{ data: { user: null }, error }` for any AuthError
 * (including a network failure, which becomes an
 * AuthRetryableFetchError), but RE-THROWS non-AuthErrors — an
 * unexpected exception in session loading/removal or the fetch
 * layer. That throw propagated through updateSession into the
 * root middleware, which returned a 500 for any request carrying
 * a session (including public pages), and the CSP/CSRF/region
 * handling after updateSession never ran. There was also no
 * timeout, so a hung Auth endpoint hung the request.
 *
 * This helper returns the user, or null when verification did
 * not complete — a returned error, a throw, or the timeout.
 * Callers treat null exactly as "unauthenticated": protected
 * and admin routes redirect to /sign-in (fail-closed, no access
 * without proof), public routes pass through (no needless
 * denial), and an auth page never redirects to /dashboard (no
 * access granted on a failed verification, and no redirect
 * loop — /sign-in is not a protected route). No internal error
 * detail, token or secret is ever exposed: the redirect is the
 * same generic session-expired redirect used for !user.
 *
 * Timeout safety: the race's loser keeps running in the
 * background (auth-js exposes no cancellation for getUser), but
 * its only side effects are the setAll cookie handler's writes
 * to the local `refreshedCookies` array, `request.cookies`, and
 * the discarded `supabaseResponse` — none of them reaches a
 * response that was already returned. The timer is always
 * cleared in the finally, so no timer leaks. A timed-out refresh
 * is simply retried on the next request; the existing session
 * cookies are NOT cleared on failure (a transient failure must
 * not sign the user out).
 */
async function getVerifiedUser(
  supabase: ReturnType<typeof createServerClient>
): Promise<User | null> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutId = setTimeout(
        () => reject(new Error('getUser timed out')),
        GET_USER_TIMEOUT_MS
      );
    });
    const {
      data: { user },
    } = await Promise.race([supabase.auth.getUser(), timeout]);
    return user;
  } catch {
    return null;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request });

  // Cookies refreshed by getUser() below (session rotation) are
  // collected here so they can be copied onto a redirect response
  // too — a bare NextResponse.redirect() would otherwise drop
  // them and the browser would keep the stale session (B2a).
  const refreshedCookies: Array<{ name: string; value: string; options: CookieOptions }> = [];

  const supabase = createServerClient(env.supabaseUrl, env.supabaseAnonKey, {
    // B3 (Task 9): Secure flag in production only (HTTPS-only
    // hosting); local dev stays http, where a secure cookie would
    // never be set. Verified against @supabase/ssr 0.12.7:
    // `cookieOptions?: CookieOptionsWithName` on both
    // createServerClient and createBrowserClient, where
    // CookieOptions = Partial<SerializeOptions> (includes
    // `secure`). httpOnly and maxAge are NOT changed here (see
    // lib/supabase/client.ts for why). sameSite ('lax', required
    // for the PKCE code-verifier cookie) and path ('/') are
    // pinned explicitly to the library defaults.
    cookieOptions: {
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
    },
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        refreshedCookies.push(...cookiesToSet);
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        supabaseResponse = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) =>
          supabaseResponse.cookies.set(name, value, options)
        );
      },
    },
  });

  // Task 11 (F5): the verification is fail-closed and total —
  // see getVerifiedUser above. A failed verification (returned
  // error, throw, or timeout) yields null, and the redirect logic
  // below treats null exactly as unauthenticated.
  const user = await getVerifiedUser(supabase);

  // Copy the refreshed session cookies onto a redirect response
  // before returning it, so a redirect never drops a rotation.
  const withRefreshedCookies = (response: NextResponse) => {
    refreshedCookies.forEach(({ name, value, options }) =>
      response.cookies.set(name, value, options)
    );
    return response;
  };

  const pathname = request.nextUrl.pathname;

  // Redirect authenticated users away from auth pages
  if (
    user &&
    (pathname.startsWith('/sign-in') ||
      pathname.startsWith('/sign-up') ||
      pathname.startsWith('/forgot-password'))
  ) {
    const redirectUrl = request.nextUrl.clone();
    redirectUrl.pathname = '/dashboard';
    redirectUrl.searchParams.delete('redirect');
    return withRefreshedCookies(NextResponse.redirect(redirectUrl));
  }

  // B2b: middleware-level gate — unauthenticated requests to the
  // auth-gated page trees redirect to /sign-in, mirroring the
  // layout checks (app/dashboard/layout.tsx,
  // app/admin/layout.tsx, app/owner/layout.tsx). Public pages,
  // /auth/callback and API routes are untouched (none of them
  // live under these prefixes); the soft-404 rewrite runs before
  // updateSession and the CSRF rejection in middleware.ts runs
  // after it, so neither path is affected.
  if (
    !user &&
    (pathname === '/dashboard' ||
      pathname.startsWith('/dashboard/') ||
      pathname === '/admin' ||
      pathname.startsWith('/admin/') ||
      pathname === '/owner' ||
      pathname.startsWith('/owner/'))
  ) {
    const signInUrl = request.nextUrl.clone();
    signInUrl.pathname = '/sign-in';
    signInUrl.searchParams.set('reason', 'session-expired');
    return withRefreshedCookies(NextResponse.redirect(signInUrl));
  }

  return supabaseResponse;
}
