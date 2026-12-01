/**
 * Repair Agent A (A3/A4/A8/A11/A12) — auth proxy routes.
 *
 * The REAL sign-in / sign-up route handlers run; only the Supabase
 * server boundary is faked. Each test uses its own `x-real-ip` so
 * the in-memory rate-limit buckets (5/min/IP) never leak between
 * tests.
 *
 * Pinned here:
 * - A4: neither proxy returns session tokens in JSON — no
 *   access_token / refresh_token anywhere in the body.
 * - A3: an unconfirmed email gets the distinct code
 *   EMAIL_NOT_CONFIRMED with the SAME generic wording as any
 *   other failure (wrong password stays plain UNAUTHORIZED).
 * - A8/A11: the friendly mapper promises only the enforced
 *   8-character floor, and the user-not-found / already-registered
 *   messages are the generic wording (no enumeration signal).
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { mapAuthError } from '@/features/auth/auth-errors';

const proxyState = vi.hoisted(() => ({
  signInResult: null as {
    data: { user: unknown; session: unknown };
    error: { code?: string; message: string } | null;
  } | null,
  signUpResult: null as {
    data: { user: unknown; session: unknown };
    error: { message: string } | null;
  } | null,
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      signInWithPassword: async () => proxyState.signInResult,
      signUp: async () => proxyState.signUpResult,
    },
  }),
}));

// Imported after the mock so the routes use the fake client.
import { POST as signInPOST } from '@/app/api/v1/auth/sign-in/route';
import { POST as signUpPOST } from '@/app/api/v1/auth/sign-up/route';

function post(
  path: string,
  body: Record<string, unknown>,
  ip: string
): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': ip },
    body: JSON.stringify(body),
  });
}

const SESSION = {
  access_token: 'secret-access-token',
  refresh_token: 'secret-refresh-token',
};

describe('POST /api/v1/auth/sign-in (A3/A4)', () => {
  beforeEach(() => {
    proxyState.signInResult = {
      data: {
        user: { id: 'user-1', email: 'a@example.test' },
        session: { ...SESSION, user: { id: 'user-1' } },
      },
      error: null,
    };
  });

  it('returns the user and NO session tokens (A4)', async () => {
    const res = await signInPOST(
      post('/api/v1/auth/sign-in', { email: 'a@example.test', password: 'pw123456' }, '10.0.0.1')
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.user).toEqual({ id: 'user-1', email: 'a@example.test' });
    expect(body.data.session).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('secret-access-token');
    expect(JSON.stringify(body)).not.toContain('secret-refresh-token');
  });

  it('unconfirmed email: distinct code, SAME generic wording (A3)', async () => {
    proxyState.signInResult = {
      data: { user: null, session: null },
      error: { code: 'email_not_confirmed', message: 'Email not confirmed' },
    };
    const res = await signInPOST(
      post('/api/v1/auth/sign-in', { email: 'a@example.test', password: 'pw123456' }, '10.0.0.2')
    );
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('EMAIL_NOT_CONFIRMED');
    expect(body.error.message).toBe('Invalid email or password.');
  });

  it('unconfirmed email detected from the message when no code is set (A3)', async () => {
    proxyState.signInResult = {
      data: { user: null, session: null },
      error: { message: 'Email not confirmed' },
    };
    const res = await signInPOST(
      post('/api/v1/auth/sign-in', { email: 'a@example.test', password: 'pw123456' }, '10.0.0.3')
    );
    const body = await res.json();
    expect(body.error.code).toBe('EMAIL_NOT_CONFIRMED');
    expect(body.error.message).toBe('Invalid email or password.');
  });

  it('wrong password: plain UNAUTHORIZED with the same wording (A3)', async () => {
    proxyState.signInResult = {
      data: { user: null, session: null },
      error: { code: 'invalid_credentials', message: 'Invalid login credentials' },
    };
    const res = await signInPOST(
      post('/api/v1/auth/sign-in', { email: 'a@example.test', password: 'wrong' }, '10.0.0.4')
    );
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error.code).toBe('UNAUTHORIZED');
    expect(body.error.message).toBe('Invalid email or password.');
  });
});

describe('POST /api/v1/auth/sign-up (A4)', () => {
  beforeEach(() => {
    proxyState.signUpResult = {
      data: {
        user: { id: 'user-2', email: 'b@example.test' },
        session: { ...SESSION, user: { id: 'user-2' } },
      },
      error: null,
    };
  });

  it('auto-confirmed sign-up returns the user and NO session tokens (A4)', async () => {
    const res = await signUpPOST(
      post(
        '/api/v1/auth/sign-up',
        { email: 'b@example.test', password: 'pw123456' },
        '10.0.1.1'
      )
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.user).toEqual({ id: 'user-2', email: 'b@example.test' });
    expect(body.data.session).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('secret-access-token');
    expect(JSON.stringify(body)).not.toContain('secret-refresh-token');
  });

  it('confirmation-required sign-up keeps the { message } shape', async () => {
    proxyState.signUpResult = {
      data: { user: { id: 'user-2', email: 'b@example.test' }, session: null },
      error: null,
    };
    const res = await signUpPOST(
      post(
        '/api/v1/auth/sign-up',
        { email: 'b@example.test', password: 'pw123456' },
        '10.0.1.2'
      )
    );
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.message).toBe(
      'Account created! Check your email to confirm your account.'
    );
  });

  it('already-registered email keeps the same success shape (anti-enumeration)', async () => {
    proxyState.signUpResult = {
      data: { user: null, session: null },
      error: { message: 'User already registered' },
    };
    const res = await signUpPOST(
      post(
        '/api/v1/auth/sign-up',
        { email: 'b@example.test', password: 'pw123456' },
        '10.0.1.3'
      )
    );
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.message).toBe(
      'Account created! Check your email to confirm your account.'
    );
  });
});

describe('auth error copy (A8/A11)', () => {
  it('weak-password copy promises only the enforced 8-character floor (A8)', () => {
    const mapped = mapAuthError({ code: 'weak_password', message: 'Password is too weak' });
    expect(mapped.code).toBe('weak-password');
    expect(mapped.message).toMatch(/at least 8 characters/);
    expect(mapped.message).not.toMatch(/mix of letters/);
  });

  it('user-not-found uses the generic wording (A11)', () => {
    const mapped = mapAuthError({ code: 'user_not_found', message: 'User not found' });
    expect(mapped.code).toBe('user-not-found');
    expect(mapped.message).toBe(
      'We could not complete that. Check your connection and try again — if it keeps failing, contact support.'
    );
    expect(mapped.message).not.toMatch(/could not find an account/i);
  });

  it('already-registered uses the generic wording (A11)', () => {
    const mapped = mapAuthError({ message: 'User already registered' });
    expect(mapped.code).toBe('already-registered');
    expect(mapped.message).toBe(
      'We could not complete that. Check your connection and try again — if it keeps failing, contact support.'
    );
    expect(mapped.message).not.toMatch(/already exist/i);
  });

  it('email-not-confirmed copy is untouched (the resend-link case)', () => {
    const mapped = mapAuthError({ code: 'email_not_confirmed', message: 'Email not confirmed' });
    expect(mapped.code).toBe('email-not-confirmed');
    expect(mapped.message).toMatch(/not confirmed yet/);
  });
});
