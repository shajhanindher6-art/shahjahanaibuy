/**
 * Cycle 4 (M-06) — health endpoint split.
 *
 * - GET /api/v1/health is the shallow liveness probe: DB ping
 *   only, no auth-user check, 200 whenever the app serves.
 * - GET /api/v1/admin/health is the deep check (DB + auth +
 *   Stripe), admin-only, with the old 200/503 contract.
 * - M-37 sub-fix: CRON_SECRET shorter than 32 chars is rejected
 *   outright (fail-closed) by the shared cron-auth helper.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  supabaseClient: null as unknown,
  adminError: null as unknown,
}));

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));

vi.mock('@/lib/api/middleware', () => ({
  logApiRequest: () => {},
  rateLimitResponse: async () => null,
  getClientIp: () => '127.0.0.1',
  requireAdmin: async () =>
    mocks.adminError !== null
      ? { error: mocks.adminError }
      : { userId: 'admin-1' },
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => mocks.supabaseClient,
}));

vi.mock('@/lib/stripe', () => ({
  getStripe: () => null,
  isStripeLiveModeBlocked: () => false,
  isStripeLiveMode: () => false,
  isStripeLiveLaunchApproved: () => false,
}));

import { checkHealth, checkShallowHealth } from '@/services/health';
import { GET as healthGET } from '@/app/api/v1/health/route';
import { GET as adminHealthGET } from '@/app/api/v1/admin/health/route';
import {
  CRON_SECRET_MIN_LENGTH,
  isValidCronAuthorization,
  isValidCronSecret,
} from '@/lib/api/cron-auth';
import { unauthorized } from '@/lib/api/responses';

function fakeSupabase({
  dbError = null as { message: string } | null,
  user = { id: 'user-1' } as { id: string } | null,
  authError = null as { message: string } | null,
  authCalls = { count: 0 },
} = {}) {
  return {
    from: () => ({
      select: () => ({
        limit: async () =>
          dbError ? { error: dbError } : { error: null, data: [{ id: 'p1' }] },
      }),
    }),
    auth: {
      getUser: async () => {
        authCalls.count += 1;
        return { data: { user }, error: authError };
      },
    },
  };
}

describe('checkShallowHealth (M-06)', () => {
  it('is healthy when the DB ping succeeds and never calls auth.getUser', async () => {
    const authCalls = { count: 0 };
    const health = await checkShallowHealth(fakeSupabase({ authCalls }) as never);
    expect(health.status).toBe('healthy');
    expect(health.checks.database.status).toBe('up');
    expect(typeof health.checks.database.latencyMs).toBe('number');
    expect(authCalls.count).toBe(0);
    expect('auth' in health.checks).toBe(false);
  });

  it('is degraded (not a throw) when the DB ping fails', async () => {
    const health = await checkShallowHealth(
      fakeSupabase({ dbError: { message: 'db down' } }) as never
    );
    expect(health.status).toBe('degraded');
    expect(health.checks.database).toEqual({ status: 'down' });
  });

  it('the deep check still reports anonymous auth as down (unchanged)', async () => {
    const health = await checkHealth(fakeSupabase({ user: null }) as never);
    expect(health.checks.auth).toEqual({ status: 'down' });
    expect(health.status).toBe('degraded');
  });
});

describe('GET /api/v1/health — shallow liveness (M-06)', () => {
  it('returns 200 with a healthy DB and no auth field', async () => {
    mocks.supabaseClient = fakeSupabase();
    const res = await healthGET(new NextRequest('http://localhost/api/v1/health'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('healthy');
    expect(body.data.checks.auth).toBeUndefined();
  });

  it('returns 200 (degraded in the body) when the DB is down', async () => {
    mocks.supabaseClient = fakeSupabase({ dbError: { message: 'db down' } });
    const res = await healthGET(new NextRequest('http://localhost/api/v1/health'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('degraded');
    expect(body.data.checks.database.status).toBe('down');
  });
});

describe('GET /api/v1/admin/health — deep check, admin only (M-06)', () => {
  let savedStripeKey: string | undefined;

  beforeEach(() => {
    savedStripeKey = process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    mocks.adminError = null;
  });

  afterEach(() => {
    if (savedStripeKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = savedStripeKey;
    mocks.adminError = null;
  });

  it('returns 200 when healthy for an admin', async () => {
    mocks.supabaseClient = fakeSupabase();
    const res = await adminHealthGET(
      new NextRequest('http://localhost/api/v1/admin/health')
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('healthy');
    expect(body.data.checks.auth).toEqual({ status: 'up' });
  });

  it('returns 503 when degraded (anonymous auth reads down)', async () => {
    mocks.supabaseClient = fakeSupabase({ user: null });
    const res = await adminHealthGET(
      new NextRequest('http://localhost/api/v1/admin/health')
    );
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.data.status).toBe('degraded');
  });

  it('refuses a non-admin caller before running any check', async () => {
    mocks.adminError = unauthorized('Admin access required');
    const authCalls = { count: 0 };
    mocks.supabaseClient = fakeSupabase({ authCalls });
    const res = await adminHealthGET(
      new NextRequest('http://localhost/api/v1/admin/health')
    );
    expect(res.status).toBe(401);
    expect(authCalls.count).toBe(0);
  });
});

describe('CRON_SECRET minimum length (M-37 sub-fix)', () => {
  it('requires at least 32 chars', () => {
    expect(CRON_SECRET_MIN_LENGTH).toBe(32);
    expect(isValidCronSecret('short')).toBe(false);
    expect(isValidCronSecret('a'.repeat(31))).toBe(false);
    expect(isValidCronSecret('a'.repeat(32))).toBe(true);
    expect(isValidCronSecret(null)).toBe(false);
    expect(isValidCronSecret(undefined)).toBe(false);
  });

  it('rejects a short secret even with the exact Bearer header', () => {
    expect(
      isValidCronAuthorization('Bearer short-secret', 'short-secret')
    ).toBe(false);
  });

  it('accepts a 32-char secret with the exact Bearer header', () => {
    const secret = 's'.repeat(32);
    expect(isValidCronAuthorization(`Bearer ${secret}`, secret)).toBe(true);
  });
});
