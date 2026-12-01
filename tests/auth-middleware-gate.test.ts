/**
 * Repair Agent B (B2) — middleware auth gate tests.
 *
 * updateSession() (lib/supabase/middleware.ts), against a mocked
 * @supabase/ssr client (no DB, no network):
 * - unauthenticated requests to /dashboard/*, /admin/*, /owner/*
 *   redirect to /sign-in (mirroring the layout checks);
 * - public pages, /auth/callback and API routes are untouched;
 * - an authenticated user on an auth page is redirected to
 *   /dashboard AND the refreshed session cookies survive on the
 *   redirect response (B2a — a bare redirect would drop them).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mwState = vi.hoisted(() => ({
  user: null as { id: string } | null,
  refresh: false,
}));

vi.mock('@supabase/ssr', () => ({
  createServerClient: (
    _url: string,
    _key: string,
    options: { cookies: { setAll: (cookies: unknown) => void } }
  ) => ({
    auth: {
      getUser: async () => {
        if (mwState.refresh) {
          options.cookies.setAll([
            {
              name: 'sb-test-auth-token',
              value: 'refreshed-value',
              options: { path: '/', httpOnly: true, sameSite: 'lax' },
            },
          ]);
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
});

async function run(path: string) {
  return updateSession(new NextRequest(`http://localhost${path}`));
}

describe('middleware gate (B2b)', () => {
  it.each(['/dashboard', '/dashboard/saved-searches', '/admin', '/admin/users', '/owner', '/owner/billing'])(
    'unauthenticated %s redirects to /sign-in',
    async (path) => {
      const res = await run(path);
      expect(res.headers.get('location')).toBe(
        'http://localhost/sign-in?reason=session-expired'
      );
    }
  );

  it.each(['/', '/search?q=headphones', '/products/macbook-air-13', '/auth/callback?code=abc', '/api/v1/pools', '/api/v1/prices/refresh'])(
    'unauthenticated %s is NOT redirected',
    async (path) => {
      const res = await run(path);
      expect(res.headers.get('location')).toBeNull();
      expect(res.status).toBe(200);
    }
  );

  it('authenticated /dashboard passes through', async () => {
    mwState.user = { id: 'user-1' };
    const res = await run('/dashboard');
    expect(res.headers.get('location')).toBeNull();
  });
});

describe('auth-page redirect keeps refreshed cookies (B2a)', () => {
  it.each(['/sign-in', '/sign-up', '/forgot-password'])(
    'authenticated %s redirects to /dashboard with the refreshed cookie',
    async (path) => {
      mwState.user = { id: 'user-1' };
      mwState.refresh = true;
      const res = await run(path);
      expect(res.headers.get('location')).toBe('http://localhost/dashboard');
      expect(res.cookies.get('sb-test-auth-token')?.value).toBe('refreshed-value');
    }
  );

  it('an unauthenticated gate redirect also carries refreshed cookies', async () => {
    mwState.refresh = true;
    const res = await run('/dashboard');
    expect(res.headers.get('location')).toBe(
      'http://localhost/sign-in?reason=session-expired'
    );
    expect(res.cookies.get('sb-test-auth-token')?.value).toBe('refreshed-value');
  });
});
