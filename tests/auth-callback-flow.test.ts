/**
 * Repair Agent A (A2/A12) — auth callback flow, updated by Repair
 * Agent C (D6): the client callback page is deleted (Next.js
 * forbids a page + route in one segment), so the OAuth-error /
 * non-recovery-gating helpers it alone used are gone with it.
 * What remains: the pure helper the recovery page still uses
 * (isExpiredRecoveryLink) plus the REAL server callback route
 * with the @supabase/ssr boundary faked: the exchange either
 * succeeds and verifies a user, or the route redirects to
 * /sign-in with a fixed error code — never raw provider text,
 * never a success claim without a session.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { isExpiredRecoveryLink } from '@/lib/auth/callback-state';
import { mapOAuthError } from '@/features/auth/auth-errors';
import { RECOVERY_LINK_EXPIRED_MESSAGE } from '@/lib/auth/recovery-session';

const ssrState = vi.hoisted(() => ({
  exchangeArgs: [] as unknown[],
  exchangeError: null as { message: string } | null,
  user: { id: 'user-1' } as { id: string } | null,
  userError: null as { message: string } | null,
  capturedCookiesOptions: null as {
    getAll: () => unknown;
    setAll: (cookies: unknown[]) => void;
  } | null,
}));

vi.mock('@supabase/ssr', () => ({
  createServerClient: (_url: string, _key: string, options: unknown) => {
    ssrState.capturedCookiesOptions = (
      options as { cookies: typeof ssrState.capturedCookiesOptions }
    ).cookies;
    return {
      auth: {
        exchangeCodeForSession: async (code: string, opts?: unknown) => {
          ssrState.exchangeArgs.push([code, opts]);
          if (ssrState.exchangeError) {
            return {
              data: { user: null, session: null },
              error: ssrState.exchangeError,
            };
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
    };
  },
}));

// Imported after the mock so the route uses the fake client.
import { GET } from '@/app/auth/callback/route';

function get(url: string) {
  return new NextRequest(`http://localhost${url}`);
}

describe('otp_expired branches to recovery copy, not Google copy (A2)', () => {
  it('isExpiredRecoveryLink is true only for type=recovery + otp_expired', () => {
    expect(isExpiredRecoveryLink('recovery', 'otp_expired')).toBe(true);
    expect(isExpiredRecoveryLink('recovery', 'access_denied')).toBe(false);
    expect(isExpiredRecoveryLink('signup', 'otp_expired')).toBe(false);
    expect(isExpiredRecoveryLink(null, 'otp_expired')).toBe(false);
  });

  it('the expired-link message is the recovery message, not the OAuth mapper text', () => {
    expect(RECOVERY_LINK_EXPIRED_MESSAGE).toMatch(/expired/i);
    expect(RECOVERY_LINK_EXPIRED_MESSAGE).not.toMatch(/Google/);
    // What the old code showed instead: the mapper's Google copy.
    expect(mapOAuthError('otp_expired').message).toMatch(/Google/);
  });
});

describe('GET /auth/callback — server exchange route (A1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ssrState.exchangeArgs = [];
    ssrState.exchangeError = null;
    ssrState.user = { id: 'user-1' };
    ssrState.userError = null;
    ssrState.capturedCookiesOptions = null;
  });

  it('redirects to /dashboard on a verified exchange', async () => {
    const res = await GET(get('/auth/callback?code=auth-code-1'));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('http://localhost/dashboard');
    expect(ssrState.exchangeArgs).toEqual([['auth-code-1', undefined]]);
  });

  it('honours a validated ?next=', async () => {
    const res = await GET(get('/auth/callback?code=auth-code-1&next=/settings'));
    expect(res.headers.get('location')).toBe('http://localhost/settings');
  });

  it('falls back to /dashboard for an unsafe ?next=', async () => {
    const res = await GET(get('/auth/callback?code=auth-code-1&next=https://evil.example'));
    expect(res.headers.get('location')).toBe('http://localhost/dashboard');
    const encoded = await GET(get('/auth/callback?code=auth-code-1&next=%2F%2Fevil.com'));
    expect(encoded.headers.get('location')).toBe('http://localhost/dashboard');
  });

  it('redirects a recovery exchange to the recovery page, not /dashboard', async () => {
    const res = await GET(get('/auth/callback?code=auth-code-1&type=recovery'));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('http://localhost/auth/recovery?type=recovery');
  });

  it('an in-flight recovery link (old /auth/callback?type=recovery target) still lands on the recovery page', async () => {
    // Already-sent reset emails point at /auth/callback?type=recovery;
    // the server route exchanges the code and redirects onward, so
    // the reset form still renders — the old target keeps working.
    const res = await GET(get('/auth/callback?code=auth-code-1&type=recovery'));
    expect(res.headers.get('location')).toBe('http://localhost/auth/recovery?type=recovery');
  });

  it('redirects to /sign-in?error=oauth when the code is missing (no exchange)', async () => {
    const res = await GET(get('/auth/callback'));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('http://localhost/sign-in?error=oauth');
    expect(ssrState.exchangeArgs).toEqual([]);
  });

  it('redirects to /sign-in?error=oauth_cancelled when the user cancels Google sign-in (access_denied)', async () => {
    // Instant signup: a cancellation gets its own fixed code so the
    // sign-in page can show the cancellation copy instead of the
    // generic OAuth-failure banner.
    const res = await GET(get('/auth/callback?error=access_denied'));
    expect(res.headers.get('location')).toBe(
      'http://localhost/sign-in?error=oauth_cancelled'
    );
    expect(ssrState.exchangeArgs).toEqual([]);
  });

  it('other provider errors still redirect to /sign-in?error=oauth', async () => {
    const res = await GET(get('/auth/callback?error=server_error'));
    expect(res.headers.get('location')).toBe('http://localhost/sign-in?error=oauth');
    expect(ssrState.exchangeArgs).toEqual([]);
  });

  it('redirects to /sign-in?error=oauth when the exchange fails', async () => {
    ssrState.exchangeError = { message: 'invalid code' };
    const res = await GET(get('/auth/callback?code=bad-code'));
    expect(res.headers.get('location')).toBe('http://localhost/sign-in?error=oauth');
    // The raw provider text never leaks into the redirect.
    expect(res.headers.get('location')).not.toContain('invalid');
  });

  it('redirects to /sign-in?error=oauth when the exchange succeeds but no user verifies', async () => {
    ssrState.user = null;
    const res = await GET(get('/auth/callback?code=auth-code-1'));
    expect(res.headers.get('location')).toBe('http://localhost/sign-in?error=oauth');
  });

  it('passes a valid flow_id through to the exchange', async () => {
    await GET(get('/auth/callback?code=auth-code-1&flow_id=abcDEF-123_456'));
    expect(ssrState.exchangeArgs).toEqual([
      ['auth-code-1', { flowId: 'abcDEF-123_456' }],
    ]);
  });

  it('does not pass an invalid flow_id through', async () => {
    await GET(get('/auth/callback?code=auth-code-1&flow_id=x'));
    expect(ssrState.exchangeArgs).toEqual([['auth-code-1', undefined]]);
  });

  it('wires the server client to the request cookies (getAll reads them)', async () => {
    const req = new NextRequest('http://localhost/auth/callback?code=auth-code-1', {
      headers: { cookie: 'sb-test-code-verifier=verifier-value' },
    });
    await GET(req);
    expect(ssrState.capturedCookiesOptions).not.toBeNull();
    const all = (await ssrState.capturedCookiesOptions?.getAll()) as Array<{
      name: string;
      value: string;
    }>;
    expect(all.some((c) => c.name === 'sb-test-code-verifier')).toBe(true);
  });
});
