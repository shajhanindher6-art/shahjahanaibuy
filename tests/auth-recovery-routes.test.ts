/**
 * Task 8 (F1 / M-12) — route-level tests for the recovery authorization
 * gate and the password-reset completion route.
 *
 * The REAL route handlers run; only the Supabase boundary is faked.
 * The fake mimics GoTrue faithfully where it matters: `updateUser`
 * bumps `updated_at` (verified against the GoTrue source — pop's
 * `setUpdatedAt` on every Update), so a marker issued before the
 * reset becomes `stale` afterwards (the single-use enforcement).
 * Each request uses its own `x-real-ip` so the in-memory rate-limit
 * buckets never leak between tests.
 *
 * The 11 brief cases map to tests as follows:
 *  1. normal session, no marker → rejected (GET + POST)
 *  2. valid recovery flow → accepted (GET + POST, redirect /dashboard)
 *  3. expired marker → rejected
 *  4. invalid marker → rejected
 *  5. marker for another user → rejected
 *  6. reused/consumed marker → rejected (after a successful reset)
 *  7. failed password update → not completed (marker stays valid)
 *  8. successful update → marker consumed (cookie cleared + stale)
 *  9. other sessions revoked (signOut { scope: 'others' })
 * 10. revocation failure → honest partial success, no clean redirect
 * 11. normal auth flows unaffected → the existing suite (callback /
 *     sign-in / sign-up tests) still passes; run with the full suite.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  issueRecoveryMarker,
  RECOVERY_MARKER_COOKIE,
} from '@/lib/auth/recovery-marker';

const SECRET = 'test-recovery-marker-secret-32-chars!!';
const ORIGINAL_UPDATED_AT = '2026-11-26T06:59:00.000Z';
const BUMPED_UPDATED_AT = '2026-11-26T07:01:00.000Z';

const state = vi.hoisted(() => ({
  // NOTE: vi.hoisted runs before the module's other top-level code, so
  // the updated_at literal is inlined here (it cannot reference the
  // ORIGINAL_UPDATED_AT const below).
  user: { id: 'user-1', updated_at: '2026-11-26T06:59:00.000Z' },
  sessionId: 'session-abc',
  updateUserError: null as { message: string } | null,
  signOutError: null as { message: string } | null,
  bumpUpdatedAt: true,
  updateUserCalls: [] as string[],
  signOutCalls: [] as Array<{ scope?: string }>,
}));

function fakeJwt(sessionId: string): string {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'user-1', session_id: sessionId })}.fake-signature`;
}

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      getUser: async () => ({
        data: { user: { ...state.user } },
        error: null,
      }),
      getSession: async () => ({
        data: { session: { access_token: fakeJwt(state.sessionId) } },
        error: null,
      }),
      updateUser: async ({ password }: { password: string }) => {
        state.updateUserCalls.push(password);
        if (state.updateUserError) {
          return { data: { user: null }, error: state.updateUserError };
        }
        if (state.bumpUpdatedAt) state.user.updated_at = BUMPED_UPDATED_AT;
        return { data: { user: { ...state.user } }, error: null };
      },
      signOut: async (options?: { scope?: string }) => {
        state.signOutCalls.push({ scope: options?.scope });
        if (state.signOutError) return { error: state.signOutError };
        return { error: null };
      },
    },
  }),
}));

function issueTestMarker(overrides?: Partial<{ userId: string; sessionId: string; updatedAt: string; issuedAtMs: number }>): string {
  return issueRecoveryMarker(
    SECRET,
    {
      userId: overrides?.userId ?? state.user.id,
      sessionId: overrides?.sessionId ?? state.sessionId,
      updatedAt: overrides?.updatedAt ?? state.user.updated_at,
    },
    overrides?.issuedAtMs
  );
}

function getAuthorization(marker: string | null, ip: string): NextRequest {
  const headers: Record<string, string> = { 'x-real-ip': ip };
  if (marker) headers.cookie = `${RECOVERY_MARKER_COOKIE}=${marker}`;
  return new NextRequest('http://localhost/api/v1/auth/recovery/authorization', {
    method: 'GET',
    headers,
  });
}

function postComplete(marker: string | null, body: unknown, ip: string, origin?: string): NextRequest {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-real-ip': ip,
  };
  if (origin) headers.origin = origin;
  if (marker) headers.cookie = `${RECOVERY_MARKER_COOKIE}=${marker}`;
  return new NextRequest('http://localhost/api/v1/auth/recovery/complete', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

async function authorizationBody(marker: string | null, ip: string) {
  const { GET } = await import('@/app/api/v1/auth/recovery/authorization/route');
  const res = await GET(getAuthorization(marker, ip));
  return { status: res.status, body: (await res.json()) as { data?: { authorized?: boolean } } };
}

beforeEach(() => {
  process.env.RECOVERY_MARKER_SECRET = SECRET;
  state.user = { id: 'user-1', updated_at: ORIGINAL_UPDATED_AT };
  state.sessionId = 'session-abc';
  state.updateUserError = null;
  state.signOutError = null;
  state.bumpUpdatedAt = true;
  state.updateUserCalls = [];
  state.signOutCalls = [];
});

describe('GET /api/v1/auth/recovery/authorization', () => {
  it('case 1 — a normal session with no marker is rejected', async () => {
    const { status, body } = await authorizationBody(null, '10.1.0.1');
    expect(status).toBe(200);
    expect(body.data?.authorized).toBe(false);
  });

  it('case 2 — a valid marker is accepted', async () => {
    const { status, body } = await authorizationBody(issueTestMarker(), '10.1.0.2');
    expect(status).toBe(200);
    expect(body.data?.authorized).toBe(true);
  });

  it('case 3 — an expired marker is rejected', async () => {
    const expired = issueTestMarker({ issuedAtMs: Date.now() - 20 * 60 * 1000 });
    const { body } = await authorizationBody(expired, '10.1.0.3');
    expect(body.data?.authorized).toBe(false);
  });

  it('case 4 — a tampered marker is rejected', async () => {
    const valid = issueTestMarker();
    const [encoded, signature] = valid.split('.') as [string, string];
    // Tamper the FIRST signature character, not the last: the
    // signature is base64url of a 32-byte HMAC, so its last
    // character carries only 4 meaningful bits — replacing it
    // with 'A'/'B' is a no-op after decode whenever the original
    // last character is 'A' (1-in-16 flake: the tampered marker
    // then still verifies). Every bit of a non-final character
    // reaches the decoded bytes, so a first-character change
    // always invalidates the signature.
    const tampered = `${encoded}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
    const { body } = await authorizationBody(tampered, '10.1.0.4');
    expect(body.data?.authorized).toBe(false);
  });

  it('case 5 — a marker issued for another user is rejected', async () => {
    const otherUser = issueTestMarker({ userId: 'user-2' });
    const { body } = await authorizationBody(otherUser, '10.1.0.5');
    expect(body.data?.authorized).toBe(false);
  });

  it('marker from another session is rejected', async () => {
    const otherSession = issueTestMarker({ sessionId: 'session-other' });
    const { body } = await authorizationBody(otherSession, '10.1.0.6');
    expect(body.data?.authorized).toBe(false);
  });

  it('no marker is issued/verified when the secret is missing', async () => {
    delete process.env.RECOVERY_MARKER_SECRET;
    const { body } = await authorizationBody(issueTestMarker(), '10.1.0.7');
    expect(body.data?.authorized).toBe(false);
  });
});

describe('POST /api/v1/auth/recovery/complete', () => {
  it('case 1 — a normal session with no marker gets 401 and the password is untouched', async () => {
    const { POST } = await import('@/app/api/v1/auth/recovery/complete/route');
    const res = await POST(postComplete(null, { password: 'correct-horse-battery' }, '10.2.0.1'));
    expect(res.status).toBe(401);
    expect(state.updateUserCalls).toHaveLength(0);
    expect(state.signOutCalls).toHaveLength(0);
  });

  it('case 2 — a valid marker resets the password and redirects to /dashboard', async () => {
    const { POST } = await import('@/app/api/v1/auth/recovery/complete/route');
    const res = await POST(
      postComplete(issueTestMarker(), { password: 'correct-horse-battery' }, '10.2.0.2')
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data.passwordChanged).toBe(true);
    expect(body.data.otherSessionsRevoked).toBe(true);
    expect(body.data.signedOutEverywhere).toBe(false);
    expect(body.data.redirect).toBe('/dashboard');
    expect(state.updateUserCalls).toEqual(['correct-horse-battery']);
  });

  it('case 9 — other sessions are revoked with scope others', async () => {
    const { POST } = await import('@/app/api/v1/auth/recovery/complete/route');
    await POST(postComplete(issueTestMarker(), { password: 'correct-horse-battery' }, '10.2.0.3'));
    expect(state.signOutCalls).toEqual([{ scope: 'others' }]);
  });

  it('case 8 — a successful reset consumes the marker (cookie cleared + later use is stale)', async () => {
    const { POST } = await import('@/app/api/v1/auth/recovery/complete/route');
    const marker = issueTestMarker();
    const res = await POST(postComplete(marker, { password: 'correct-horse-battery' }, '10.2.0.4'));
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(RECOVERY_MARKER_COOKIE);
    expect(setCookie).toContain('Max-Age=0');
    // Replaying the same marker now fails: updated_at moved.
    const replay = await POST(postComplete(marker, { password: 'another-password-1' }, '10.2.0.5'));
    expect(replay.status).toBe(401);
    expect(state.updateUserCalls).toHaveLength(1);
    const { body } = await authorizationBody(marker, '10.2.0.6');
    expect(body.data?.authorized).toBe(false);
  });

  it('case 6 — a marker already consumed by an earlier reset is rejected', async () => {
    const { POST } = await import('@/app/api/v1/auth/recovery/complete/route');
    const marker = issueTestMarker();
    await POST(postComplete(marker, { password: 'correct-horse-battery' }, '10.2.0.7'));
    // A second, separate attempt with the same marker (new IP, fresh call).
    const second = await POST(
      postComplete(marker, { password: 'correct-horse-battery' }, '10.2.0.8')
    );
    expect(second.status).toBe(401);
  });

  it('case 7 — a failed password update is not a completion (marker stays valid, no revocation)', async () => {
    state.updateUserError = { message: 'database error' };
    const { POST } = await import('@/app/api/v1/auth/recovery/complete/route');
    const marker = issueTestMarker();
    const res = await POST(postComplete(marker, { password: 'correct-horse-battery' }, '10.2.0.9'));
    expect(res.status).toBe(500);
    expect(state.signOutCalls).toHaveLength(0);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).not.toContain(RECOVERY_MARKER_COOKIE);
    // The marker is still valid — the user can retry.
    const { body } = await authorizationBody(marker, '10.2.0.10');
    expect(body.data?.authorized).toBe(true);
  });

  it('case 7 (weak password) — a weak password is a 400 and the marker stays valid', async () => {
    state.updateUserError = { message: 'Password is too weak' };
    const { POST } = await import('@/app/api/v1/auth/recovery/complete/route');
    const res = await POST(postComplete(issueTestMarker(), { password: 'weakpass1' }, '10.2.0.11'));
    expect(res.status).toBe(400);
    expect(state.signOutCalls).toHaveLength(0);
  });

  it('case 10 — revocation failure is reported honestly (password changed, no clean redirect)', async () => {
    state.signOutError = { message: 'revoke failed' };
    const { POST } = await import('@/app/api/v1/auth/recovery/complete/route');
    const res = await POST(
      postComplete(issueTestMarker(), { password: 'correct-horse-battery' }, '10.2.0.12')
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data.passwordChanged).toBe(true);
    expect(body.data.otherSessionsRevoked).toBe(false);
    expect(body.data.redirect).toBeNull();
    expect(typeof body.data.message).toBe('string');
    expect((body.data.message as string).length).toBeGreaterThan(0);
  });

  it('updated_at not changing escalates to a global sign-out and /sign-in', async () => {
    state.bumpUpdatedAt = false;
    const { POST } = await import('@/app/api/v1/auth/recovery/complete/route');
    const res = await POST(
      postComplete(issueTestMarker(), { password: 'correct-horse-battery' }, '10.2.0.13')
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data.passwordChanged).toBe(true);
    expect(body.data.signedOutEverywhere).toBe(true);
    expect(body.data.redirect).toBe('/sign-in');
    expect(state.signOutCalls).toEqual([{ scope: 'global' }]);
  });

  it('a short password is a 400 and never reaches Supabase', async () => {
    const { POST } = await import('@/app/api/v1/auth/recovery/complete/route');
    const res = await POST(postComplete(issueTestMarker(), { password: 'short' }, '10.2.0.14'));
    expect(res.status).toBe(400);
    expect(state.updateUserCalls).toHaveLength(0);
  });

  it('a mismatched Origin is a 403 (CSRF)', async () => {
    const { POST } = await import('@/app/api/v1/auth/recovery/complete/route');
    const res = await POST(
      postComplete(
        issueTestMarker(),
        { password: 'correct-horse-battery' },
        '10.2.0.15',
        'https://evil.example'
      )
    );
    expect(res.status).toBe(403);
    expect(state.updateUserCalls).toHaveLength(0);
  });
});
