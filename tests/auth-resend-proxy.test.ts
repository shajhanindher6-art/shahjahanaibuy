/**
 * Repair Agent A (A5/A12) — verification-email resend proxy.
 *
 * The REAL resend route runs; only the Supabase server boundary is
 * faked. The rate-limit test uses one IP for the whole burst (the
 * limit is 5/min/IP); every other test uses its own `x-real-ip`
 * so buckets never leak between tests.
 *
 * Pinned here:
 * - the resend runs server-side with type 'signup' + the
 *   /auth/callback redirect target;
 * - the response is the same generic success whether Supabase
 *   succeeds or fails (no enumeration);
 * - the 6th call inside one minute from one IP is a 429.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const resendState = vi.hoisted(() => ({
  calls: [] as Array<{ type: string; email: string; options?: unknown }>,
  error: null as { message: string } | null,
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      resend: async (args: { type: string; email: string; options?: unknown }) => {
        resendState.calls.push(args);
        return { data: {}, error: resendState.error };
      },
    },
  }),
}));

// Imported after the mock so the route uses the fake client.
import { POST } from '@/app/api/v1/auth/resend/route';

function post(email: unknown, ip: string): NextRequest {
  return new NextRequest('http://localhost/api/v1/auth/resend', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': ip },
    body: JSON.stringify({ email }),
  });
}

describe('POST /api/v1/auth/resend (A5)', () => {
  beforeEach(() => {
    resendState.calls = [];
    resendState.error = null;
  });

  it('resends server-side with type signup + /auth/callback redirect, generic success', async () => {
    const res = await POST(post('c@example.test', '10.0.2.1'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.message).toBe(
      'If an account exists for this email, a verification link has been sent.'
    );
    expect(resendState.calls).toHaveLength(1);
    expect(resendState.calls[0]?.type).toBe('signup');
    expect(resendState.calls[0]?.email).toBe('c@example.test');
    const options = resendState.calls[0]?.options as { emailRedirectTo?: string };
    expect(options?.emailRedirectTo).toContain('/auth/callback');
  });

  it('a Supabase failure still answers the same generic success (no enumeration)', async () => {
    resendState.error = { message: 'Email rate limit exceeded' };
    const res = await POST(post('nobody@example.test', '10.0.2.2'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.message).toBe(
      'If an account exists for this email, a verification link has been sent.'
    );
    expect(JSON.stringify(body)).not.toContain('rate limit');
  });

  it('rejects an invalid email with 400', async () => {
    const res = await POST(post('not-an-email', '10.0.2.3'));
    expect(res.status).toBe(400);
    expect(resendState.calls).toHaveLength(0);
  });

  it('rate-limits: the 6th call in a minute from one IP is a 429', async () => {
    const ip = '10.0.2.9';
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await POST(post('c@example.test', ip));
      statuses.push(res.status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    const last = await POST(post('c@example.test', ip));
    expect(last.status).toBe(429);
    const body = await last.json();
    expect(body.error.code).toBe('RATE_LIMITED');
  });
});
