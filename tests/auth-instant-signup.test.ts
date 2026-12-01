/**
 * Instant signup & optional email verification — behaviour tests.
 *
 * Covers the new code from this task with the REAL modules under
 * test and only the Supabase boundary faked (same convention as
 * tests/require-admin-deny.test.ts and tests/auth-callback-flow.test.ts):
 *
 * 1. `requireVerifiedEmail` (lib/api/middleware.ts): unsigned → 401,
 *    signed-in but unconfirmed email user → 403, confirmed user →
 *    passes, Google-confirmed user → passes, getUser throwing → 500.
 * 2. `/auth/callback` distinguishes a cancelled Google sign-in
 *    (access_denied) with ?error=oauth_cancelled instead of the
 *    generic ?error=oauth, and still honours a validated ?next=.
 * 3. Source pins: the dashboard layout no longer redirects
 *    unverified users to /verify-email and renders the reminder;
 *    the five sensitive routes require a verified email while the
 *    read-only routes stay session-only; the sign-in page shows the
 *    cancellation copy and passes ?redirect= through Google; the
 *    sign-up page shows a clear success toast on instant login.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireVerifiedEmail } from '@/lib/api/middleware';

const root = process.cwd();
function read(rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

// --- requireVerifiedEmail: mocked Supabase server boundary --------

type SessionUser = {
  id: string;
  email_confirmed_at?: string | null;
  app_metadata?: { provider?: string };
} | null;

const state = vi.hoisted(() => ({
  user: null as SessionUser,
  throwOnGetUser: false,
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      getUser: async () => {
        if (state.throwOnGetUser) throw new Error('auth down');
        return { data: { user: state.user }, error: null };
      },
    },
  }),
}));

vi.mock('@/lib/supabase/service', () => ({
  createSupabaseServiceClient: () => null,
}));

function sensitiveRequest() {
  return new NextRequest('http://localhost/api/v1/account', { method: 'DELETE' });
}

async function errorBody(res: NextResponse) {
  return (await res.json()) as {
    success: boolean;
    error: { code: string; message: string };
  };
}

describe('requireVerifiedEmail — real middleware, mocked Supabase boundary', () => {
  beforeEach(() => {
    state.user = null;
    state.throwOnGetUser = false;
  });

  it('unsigned user → 401', async () => {
    state.user = null;
    const result = await requireVerifiedEmail(sensitiveRequest());
    expect('error' in result).toBe(true);
    if ('error' in result) {
      expect(result.error.status).toBe(401);
      expect((await errorBody(result.error)).error.code).toBe('UNAUTHORIZED');
    }
  });

  it('signed-in but unconfirmed email user → 403 with a verify instruction', async () => {
    state.user = { id: 'user-1', email_confirmed_at: null, app_metadata: { provider: 'email' } };
    const result = await requireVerifiedEmail(sensitiveRequest());
    expect('error' in result).toBe(true);
    if ('error' in result) {
      expect(result.error.status).toBe(403);
      const body = await errorBody(result.error);
      expect(body.error.code).toBe('FORBIDDEN');
      expect(body.error.message).toMatch(/verify your email/i);
    }
  });

  it('confirmed email user → passes with the user id', async () => {
    state.user = {
      id: 'user-2',
      email_confirmed_at: '2026-11-27T00:00:00.000Z',
      app_metadata: { provider: 'email' },
    };
    const result = await requireVerifiedEmail(sensitiveRequest());
    expect(result).toEqual({ userId: 'user-2' });
  });

  it('Google user (provider-confirmed email) → passes', async () => {
    state.user = {
      id: 'user-3',
      email_confirmed_at: '2026-11-27T00:00:00.000Z',
      app_metadata: { provider: 'google' },
    };
    const result = await requireVerifiedEmail(sensitiveRequest());
    expect(result).toEqual({ userId: 'user-3' });
  });

  it('getUser throwing → 500 (fail closed, never a pass)', async () => {
    state.user = { id: 'user-4', email_confirmed_at: '2026-11-27T00:00:00.000Z' };
    state.throwOnGetUser = true;
    const result = await requireVerifiedEmail(sensitiveRequest());
    expect('error' in result).toBe(true);
    if ('error' in result) expect(result.error.status).toBe(500);
  });
});

// --- /auth/callback: cancellation vs generic OAuth failure --------

const ssrState = vi.hoisted(() => ({
  exchangeError: null as { message: string } | null,
  user: { id: 'user-1' } as { id: string } | null,
  userError: null as { message: string } | null,
}));

vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({
    auth: {
      exchangeCodeForSession: async () => {
        if (ssrState.exchangeError) {
          return { data: { user: null, session: null }, error: ssrState.exchangeError };
        }
        return {
          data: { user: ssrState.user, session: { access_token: 'tok' } },
          error: null,
        };
      },
      getUser: async () => ({
        data: { user: ssrState.user },
        error: ssrState.userError,
      }),
    },
  }),
}));

// Imported after the mock so the route uses the fake client.
import { GET } from '@/app/auth/callback/route';

function callbackRequest(query: string) {
  return new NextRequest(`http://localhost/auth/callback${query}`);
}

function redirectTarget(res: NextResponse): string {
  const location = res.headers.get('location') ?? '';
  return new URL(location, 'http://localhost').pathname + new URL(location, 'http://localhost').search;
}

describe('/auth/callback — Google cancellation is distinguished', () => {
  beforeEach(() => {
    ssrState.exchangeError = null;
    ssrState.user = { id: 'user-1' };
    ssrState.userError = null;
  });

  it('?error=access_denied → /sign-in?error=oauth_cancelled', async () => {
    const res = await GET(callbackRequest('?error=access_denied'));
    expect(res.status).toBe(307);
    expect(redirectTarget(res)).toBe('/sign-in?error=oauth_cancelled');
  });

  it('?error_code=access_denied → oauth_cancelled too', async () => {
    const res = await GET(callbackRequest('?error=access_denied&error_code=access_denied'));
    expect(redirectTarget(res)).toBe('/sign-in?error=oauth_cancelled');
  });

  it('other provider errors still → /sign-in?error=oauth', async () => {
    const res = await GET(callbackRequest('?error=server_error'));
    expect(redirectTarget(res)).toBe('/sign-in?error=oauth');
  });

  it('a valid code with ?next= still lands on the validated path', async () => {
    const res = await GET(callbackRequest('?code=abc&next=/billing'));
    expect(redirectTarget(res)).toBe('/billing');
  });

  it('a valid code without ?next= still lands on /dashboard', async () => {
    const res = await GET(callbackRequest('?code=abc'));
    expect(redirectTarget(res)).toBe('/dashboard');
  });
});

// --- Source pins for the instant-signup wiring --------------------

describe('instant signup wiring — source pins', () => {
  it('dashboard layout never redirects unverified users and renders the reminder', () => {
    const layout = read('app/dashboard/layout.tsx');
    expect(layout).not.toContain("redirect('/verify-email')");
    expect(layout).not.toContain('shouldRedirectToVerifyEmail');
    expect(layout).toContain('EmailVerificationReminder');
    // The session gate itself is unchanged.
    expect(layout).toContain("redirect('/sign-in?reason=session-expired')");
  });

  it('the five sensitive routes require a verified email', () => {
    for (const route of [
      'app/api/v1/account/route.ts',
      'app/api/v1/subscriptions/checkout/route.ts',
      'app/api/v1/subscriptions/portal/route.ts',
      'app/api/v1/subscriptions/route.ts',
      'app/api/v1/data/export/route.ts',
    ]) {
      expect(read(route)).toContain('requireVerifiedEmail');
    }
    // The subscription upsert (POST) is gated, the read (GET) is not.
    const subs = read('app/api/v1/subscriptions/route.ts');
    expect(subs).toContain('requireVerifiedEmail');
    expect(subs).toContain('requireAuth');
  });

  it('read-only routes stay session-only (no verification gate)', () => {
    expect(read('app/api/v1/subscriptions/history/route.ts')).toContain('requireAuth');
    expect(read('app/api/v1/subscriptions/history/route.ts')).not.toContain(
      'requireVerifiedEmail'
    );
  });

  it('sign-in page shows the cancellation copy and passes ?redirect= through Google', () => {
    const page = read('app/sign-in/page.tsx');
    expect(page).toContain("searchParams.get('error') === 'oauth_cancelled'");
    expect(page).toContain('You cancelled Google sign-in.');
    expect(page).toContain('signInWithGoogle(redirect)');
  });

  it('sign-up page shows a clear success toast on instant login', () => {
    const page = read('app/sign-up/page.tsx');
    expect(page).toContain('Account created — welcome to SmartBuy AI!');
    expect(page).toContain("router.push('/dashboard')");
  });

  it('callback route maps access_denied to oauth_cancelled', () => {
    const route = read('app/auth/callback/route.ts');
    expect(route).toContain("'oauth_cancelled'");
    expect(route).toContain("=== 'access_denied'");
  });

  it('reminder banner uses the exact brief wording and never claims a false verified state', () => {
    const reminder = read('components/dashboard/email-verification-reminder.tsx');
    expect(reminder).toContain('Verify your email to improve account security.');
    expect(reminder).toContain('shouldRedirectToVerifyEmail(user)');
    expect(reminder).not.toContain('Verified');
  });
});
