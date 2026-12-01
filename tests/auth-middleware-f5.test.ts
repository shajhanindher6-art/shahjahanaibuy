/**
 * Task 11 (F5) — middleware authentication verification failure
 * handling (lib/supabase/middleware.ts, updateSession).
 *
 * The old code awaited `supabase.auth.getUser()` bare: a thrown
 * verification error propagated through updateSession into the
 * root middleware, which returned a 500 for any request carrying
 * a session (including public pages), and there was no timeout,
 * so a hung Auth endpoint hung the request. These tests drive
 * the REAL updateSession (not source string matching) against a
 * mocked @supabase/ssr client, and prove the fix:
 *
 * - Success: a verified user passes protected routes, is
 *   redirected off auth pages, and refreshed cookies propagate.
 * - Returned auth error (invalid/expired session): protected and
 *   admin routes redirect to /sign-in (fail-closed); public
 *   routes pass through with 200.
 * - Thrown network exception / unexpected exception: updateSession
 *   does NOT throw — it returns a valid response, fail-closed for
 *   protected/admin routes, pass-through for public routes.
 * - Redirect-loop prevention: the /sign-in target of a failed
 *   verification never redirects again.
 * - Cookie refresh propagation on success (B2a regression) and
 *   NO refreshed cookie on a failed verification.
 * - Timeout: a getUser that never settles is bounded by the 5 s
 *   race (fake timers, so the test does not wait 5 s of wall time).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const mwState = vi.hoisted(() => ({
  user: null as { id: string } | null,
  refresh: false,
  getUserError: null as { message: string } | null,
  getUserThrows: null as unknown,
  getUserHangs: false,
}));

vi.mock('@supabase/ssr', () => ({
  createServerClient: (
    _url: string,
    _key: string,
    options: { cookies: { setAll: (cookies: unknown) => void } }
  ) => ({
    auth: {
      getUser: async () => {
        if (mwState.getUserHangs) {
          // Never settles — the timeout must bound it.
          return new Promise(() => {});
        }
        if (mwState.getUserThrows) {
          throw mwState.getUserThrows;
        }
        if (mwState.refresh) {
          options.cookies.setAll([
            {
              name: 'sb-test-auth-token',
              value: 'refreshed-value',
              options: { path: '/', httpOnly: true, sameSite: 'lax' },
            },
          ]);
        }
        if (mwState.getUserError) {
          return { data: { user: null }, error: mwState.getUserError };
        }
        return { data: { user: mwState.user } };
      },
    },
  }),
}));

import { updateSession } from '@/lib/supabase/middleware';

beforeEach(() => {
  mwState.user = null;
  mwState.refresh = false;
  mwState.getUserError = null;
  mwState.getUserThrows = null;
  mwState.getUserHangs = false;
});

afterEach(() => {
  vi.useRealTimers();
});

async function run(path: string) {
  return updateSession(new NextRequest(`http://localhost${path}`));
}

const SIGN_IN_REDIRECT = 'http://localhost/sign-in?reason=session-expired';

describe('F5 — successful verification (regression)', () => {
  it('a verified user passes protected routes and is redirected off auth pages', async () => {
    mwState.user = { id: 'user-1' };
    expect((await run('/dashboard')).headers.get('location')).toBeNull();
    expect((await run('/admin/users')).headers.get('location')).toBeNull();
    expect((await run('/owner')).headers.get('location')).toBeNull();
    expect((await run('/sign-in')).headers.get('location')).toBe(
      'http://localhost/dashboard'
    );
  });

  it('a verified user keeps refreshed cookies on pass-through and redirect (B2a)', async () => {
    mwState.user = { id: 'user-1' };
    mwState.refresh = true;
    const passThrough = await run('/dashboard');
    expect(passThrough.headers.get('location')).toBeNull();
    expect(passThrough.cookies.get('sb-test-auth-token')?.value).toBe(
      'refreshed-value'
    );
    const redirect = await run('/sign-in');
    expect(redirect.headers.get('location')).toBe('http://localhost/dashboard');
    expect(redirect.cookies.get('sb-test-auth-token')?.value).toBe(
      'refreshed-value'
    );
  });
});

describe('F5 — returned authentication error (invalid/expired session)', () => {
  beforeEach(() => {
    mwState.getUserError = { message: 'Invalid JWT' };
  });

  it.each(['/dashboard', '/dashboard/saved-searches', '/admin', '/admin/users', '/owner', '/owner/billing'])(
    'protected/admin %s redirects to /sign-in (fail-closed)',
    async (path) => {
      const res = await run(path);
      expect(res.headers.get('location')).toBe(SIGN_IN_REDIRECT);
      expect(res.status).toBe(307);
    }
  );

  it.each(['/', '/search?q=headphones', '/products/macbook-air-13', '/auth/callback?code=abc', '/api/v1/pools'])(
    'public %s passes through with 200 (no needless denial)',
    async (path) => {
      const res = await run(path);
      expect(res.headers.get('location')).toBeNull();
      expect(res.status).toBe(200);
    }
  );

  it('a refresh that completed before the verification failed still propagates (B2a)', async () => {
    // In the real flow the refresh runs BEFORE the /user call, so
    // a refresh can succeed even when the verification then fails
    // (e.g. the user was deleted after the refresh, or /user
    // returned a transient 500). Those refreshed tokens are valid
    // and a redirect must never drop them — the failure is in the
    // verification, not the refresh.
    mwState.refresh = true;
    const res = await run('/dashboard');
    expect(res.headers.get('location')).toBe(SIGN_IN_REDIRECT);
    expect(res.cookies.get('sb-test-auth-token')?.value).toBe('refreshed-value');
  });
});

describe('F5 — thrown verification error (network / unexpected exception)', () => {
  it.each([
    ['network failure', new Error('fetch failed')],
    ['unexpected exception', new TypeError('cannot read properties of null')],
    ['non-Error throw', 'boom'],
  ])(
    'updateSession does NOT throw on %s — it returns a valid response',
    async (_label, thrown) => {
      mwState.getUserThrows = thrown;
      // If updateSession threw, this await would reject and fail the test.
      const res = await run('/dashboard');
      expect(res.headers.get('location')).toBe(SIGN_IN_REDIRECT);
      expect(res.status).toBe(307);
    }
  );

  it('admin and owner routes are fail-closed on a thrown verification', async () => {
    mwState.getUserThrows = new Error('fetch failed');
    for (const path of ['/admin', '/admin/users', '/owner', '/owner/billing']) {
      const res = await run(path);
      expect(res.headers.get('location')).toBe(SIGN_IN_REDIRECT);
    }
  });

  it('public routes stay available when verification throws', async () => {
    mwState.getUserThrows = new Error('fetch failed');
    for (const path of ['/', '/search?q=headphones', '/auth/callback?code=abc', '/api/v1/pools']) {
      const res = await run(path);
      expect(res.headers.get('location')).toBeNull();
      expect(res.status).toBe(200);
    }
  });

  it('no refreshed cookie is applied when verification throws', async () => {
    mwState.getUserThrows = new Error('fetch failed');
    mwState.refresh = true;
    const res = await run('/dashboard');
    expect(res.headers.get('location')).toBe(SIGN_IN_REDIRECT);
    expect(res.cookies.get('sb-test-auth-token')).toBeUndefined();
  });
});

describe('F5 — redirect-loop prevention', () => {
  it('the /sign-in target of a failed verification never redirects again', async () => {
    mwState.getUserThrows = new Error('fetch failed');
    const gate = await run('/dashboard');
    expect(gate.headers.get('location')).toBe(SIGN_IN_REDIRECT);
    // Follow the redirect: /sign-in is not a protected route, so
    // the same failing verification must NOT redirect again.
    const signIn = await run('/sign-in?reason=session-expired');
    expect(signIn.headers.get('location')).toBeNull();
    expect(signIn.status).toBe(200);
    // And an auth page never redirects a failed verification to
    // /dashboard (no access granted without proof).
    const signUp = await run('/sign-up');
    expect(signUp.headers.get('location')).toBeNull();
    expect(signUp.status).toBe(200);
  });
});

describe('F5 — timeout', () => {
  it('a getUser that never settles is bounded: protected routes redirect, public routes pass', async () => {
    mwState.getUserHangs = true;
    vi.useFakeTimers();
    try {
      const gatePromise = run('/dashboard');
      const publicPromise = run('/');
      // Advance past the 5 s verification timeout (fake timers,
      // so this costs no wall time).
      await vi.advanceTimersByTimeAsync(5000);
      const gate = await gatePromise;
      expect(gate.headers.get('location')).toBe(SIGN_IN_REDIRECT);
      expect(gate.status).toBe(307);
      const pub = await publicPromise;
      expect(pub.headers.get('location')).toBeNull();
      expect(pub.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});
