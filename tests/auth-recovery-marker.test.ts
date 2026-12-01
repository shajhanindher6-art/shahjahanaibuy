/**
 * Task 8 (F1 / M-12) — unit tests for the recovery-authorization marker.
 *
 * Pure crypto + expiry/binding checks; no network, no Supabase, no
 * session. The secret is passed explicitly (the lib reads the env
 * lazily only in `getRecoveryMarkerSecret`).
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  decodeAccessTokenSessionId,
  getRecoveryMarkerSecret,
  issueRecoveryMarker,
  verifyRecoveryMarker,
  RECOVERY_MARKER_TTL_SECONDS,
  type RecoveryMarkerClaims,
} from '@/lib/auth/recovery-marker';

const SECRET = 'test-recovery-marker-secret-32-chars!!';
const NOW = new Date('2026-11-26T07:00:00.000Z').getTime();
const CLAIMS: RecoveryMarkerClaims = {
  userId: 'user-1',
  sessionId: 'session-abc',
  updatedAt: '2026-11-26T06:59:00.000Z',
};

function fakeJwt(sessionId: string | null): string {
  const payload =
    sessionId === null ? { sub: 'user-1' } : { sub: 'user-1', session_id: sessionId };
  const b64 = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.fake-signature`;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('issueRecoveryMarker / verifyRecoveryMarker', () => {
  it('a freshly issued marker verifies for the same user/session/updated_at', () => {
    const token = issueRecoveryMarker(SECRET, CLAIMS, NOW);
    expect(verifyRecoveryMarker(SECRET, token, CLAIMS, NOW)).toEqual({ valid: true });
  });

  it('rejects an expired marker', () => {
    const token = issueRecoveryMarker(SECRET, CLAIMS, NOW);
    const afterExpiry = NOW + (RECOVERY_MARKER_TTL_SECONDS + 1) * 1000;
    expect(verifyRecoveryMarker(SECRET, token, CLAIMS, afterExpiry)).toEqual({
      valid: false,
      reason: 'expired',
    });
  });

  it('rejects a marker whose payload was tampered with (bad signature)', () => {
    const token = issueRecoveryMarker(SECRET, CLAIMS, NOW);
    const [encoded, signature] = token.split('.') as [string, string];
    const tamperedPayload = Buffer.from(
      JSON.stringify({ v: 1, sub: 'user-1', sid: 'session-abc', uat: CLAIMS.updatedAt, iat: 1, exp: 9999999999 })
    ).toString('base64url');
    void encoded;
    expect(
      verifyRecoveryMarker(SECRET, `${tamperedPayload}.${signature}`, CLAIMS, NOW)
    ).toEqual({ valid: false, reason: 'bad-signature' });
  });

  it('rejects a marker verified with a different secret', () => {
    const token = issueRecoveryMarker(SECRET, CLAIMS, NOW);
    expect(
      verifyRecoveryMarker('a-different-secret-that-is-long-enough!!', token, CLAIMS, NOW)
    ).toEqual({ valid: false, reason: 'bad-signature' });
  });

  it('rejects a marker presented for another user', () => {
    const token = issueRecoveryMarker(SECRET, CLAIMS, NOW);
    expect(
      verifyRecoveryMarker(SECRET, token, { ...CLAIMS, userId: 'user-2' }, NOW)
    ).toEqual({ valid: false, reason: 'user-mismatch' });
  });

  it('rejects a marker presented from another session', () => {
    const token = issueRecoveryMarker(SECRET, CLAIMS, NOW);
    expect(
      verifyRecoveryMarker(SECRET, token, { ...CLAIMS, sessionId: 'session-other' }, NOW)
    ).toEqual({ valid: false, reason: 'session-mismatch' });
  });

  it('rejects a reused marker after the password changed (updated_at moved)', () => {
    // This is the single-use enforcement: the marker records updated_at
    // at issuance; after the password update GoTrue bumps it, so the
    // same token is now stale.
    const token = issueRecoveryMarker(SECRET, CLAIMS, NOW);
    const afterReset = {
      ...CLAIMS,
      updatedAt: '2026-11-26T07:01:00.000Z',
    };
    expect(verifyRecoveryMarker(SECRET, token, afterReset, NOW + 60_000)).toEqual({
      valid: false,
      reason: 'stale',
    });
  });

  it('rejects a missing token', () => {
    expect(verifyRecoveryMarker(SECRET, null, CLAIMS, NOW)).toEqual({
      valid: false,
      reason: 'missing',
    });
    expect(verifyRecoveryMarker(SECRET, '', CLAIMS, NOW)).toEqual({
      valid: false,
      reason: 'missing',
    });
  });

  it('rejects malformed tokens', async () => {
    expect(verifyRecoveryMarker(SECRET, 'not-a-token', CLAIMS, NOW)).toEqual({
      valid: false,
      reason: 'malformed',
    });
    expect(verifyRecoveryMarker(SECRET, 'a.b.c', CLAIMS, NOW)).toEqual({
      valid: false,
      reason: 'malformed',
    });
    // A payload that is not JSON, signed correctly, reaches the
    // payload-parse failure (signature is checked first, so a valid
    // signature over a non-JSON payload is the only way here).
    const { createHmac } = await import('node:crypto');
    const payload = Buffer.from('not-json').toString('base64url');
    const signature = createHmac('sha256', SECRET).update(payload).digest().toString('base64url');
    expect(verifyRecoveryMarker(SECRET, `${payload}.${signature}`, CLAIMS, NOW)).toEqual({
      valid: false,
      reason: 'malformed',
    });
  });

  it('the marker lives 15 minutes', () => {
    expect(RECOVERY_MARKER_TTL_SECONDS).toBe(15 * 60);
    const token = issueRecoveryMarker(SECRET, CLAIMS, NOW);
    const justBeforeExpiry = NOW + RECOVERY_MARKER_TTL_SECONDS * 1000 - 1000;
    expect(verifyRecoveryMarker(SECRET, token, CLAIMS, justBeforeExpiry)).toEqual({
      valid: true,
    });
  });
});

describe('getRecoveryMarkerSecret', () => {
  it('returns null when the secret is missing', () => {
    vi.stubEnv('RECOVERY_MARKER_SECRET', '');
    expect(getRecoveryMarkerSecret()).toBeNull();
  });

  it('returns null when the secret is too short', () => {
    vi.stubEnv('RECOVERY_MARKER_SECRET', 'too-short');
    expect(getRecoveryMarkerSecret()).toBeNull();
  });

  it('returns the secret when it is long enough', () => {
    vi.stubEnv('RECOVERY_MARKER_SECRET', SECRET);
    expect(getRecoveryMarkerSecret()).toBe(SECRET);
  });
});

describe('decodeAccessTokenSessionId', () => {
  it('reads session_id out of a JWT payload', () => {
    expect(decodeAccessTokenSessionId(fakeJwt('session-abc'))).toBe('session-abc');
  });

  it('returns null when the JWT has no session_id', () => {
    expect(decodeAccessTokenSessionId(fakeJwt(null))).toBeNull();
  });

  it('returns null for garbage input', () => {
    expect(decodeAccessTokenSessionId(null)).toBeNull();
    expect(decodeAccessTokenSessionId('')).toBeNull();
    expect(decodeAccessTokenSessionId('not-a-jwt')).toBeNull();
    expect(decodeAccessTokenSessionId('a.b')).toBeNull();
  });
});
