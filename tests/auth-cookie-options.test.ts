/**
 * Repair Agent B (B3, B11) — auth cookie option tests.
 *
 * B3: the Secure flag is passed to @supabase/ssr in production
 * ONLY (verified against the installed 0.12.7 types:
 * `cookieOptions?: CookieOptionsWithName`, CookieOptions =
 * Partial<SerializeOptions>). httpOnly and maxAge are NOT changed.
 * Task 9: sameSite ('lax') and path ('/') are now pinned
 * explicitly to the library defaults (lax is required for the
 * PKCE code-verifier cookie; pinning guards against a future
 * library default change). B11: the sb_verify_skipped cookie gets
 * Secure in production only, keeping path / max-age (7 days) /
 * SameSite as-is.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
function read(rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

describe('Secure cookie flag in production only (B3)', () => {
  it.each([
    'lib/supabase/client.ts',
    'lib/supabase/server.ts',
    'lib/supabase/middleware.ts',
  ])('%s passes cookieOptions secure in production only', (rel) => {
    const src = read(rel);
    expect(src).toContain('cookieOptions');
    expect(src).toContain("secure: process.env.NODE_ENV === 'production'");
  });

  it.each([
    'lib/supabase/client.ts',
    'lib/supabase/server.ts',
    'lib/supabase/middleware.ts',
  ])('%s pins sameSite lax and path / explicitly (Task 9)', (rel) => {
    const src = read(rel);
    expect(src).toContain("sameSite: 'lax'");
    expect(src).toContain("path: '/'");
  });

  it('does not set httpOnly or maxAge options in the Supabase clients', () => {
    for (const rel of ['lib/supabase/client.ts', 'lib/supabase/server.ts', 'lib/supabase/middleware.ts']) {
      const src = read(rel);
      // No option keys are set (the words appear only in the B3
      // comment explaining what is NOT changed).
      expect(src).not.toContain('httpOnly:');
      expect(src).not.toContain('maxAge:');
    }
  });

  it('does not set a cookie domain anywhere in the Supabase clients (host-only)', () => {
    for (const rel of ['lib/supabase/client.ts', 'lib/supabase/server.ts', 'lib/supabase/middleware.ts']) {
      const src = read(rel);
      expect(src).not.toContain('domain:');
    }
  });
});

describe('sb_verify_skipped cookie Secure flag (B11)', () => {
  it('adds Secure in production only, keeping path / max-age / SameSite', () => {
    const src = read('lib/auth/email-verification.ts');
    expect(src).toContain("process.env.NODE_ENV === 'production' ? '; Secure' : ''");
    expect(src).toContain('SameSite=Lax');
    expect(src).toContain('VERIFY_SKIP_COOKIE_MAX_AGE_SECONDS');
  });
});

describe('setVerifySkippedCookie runtime (B11)', () => {
  let captured = '';

  beforeEach(() => {
    captured = '';
    const doc = {};
    Object.defineProperty(doc, 'cookie', {
      get: () => captured,
      set: (v: string) => {
        captured = v;
      },
      configurable: true,
    });
    vi.stubGlobal('document', doc);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('sets no Secure flag outside production', async () => {
    const { setVerifySkippedCookie } = await import('@/lib/auth/email-verification');
    setVerifySkippedCookie();
    expect(captured).toContain('sb_verify_skipped=1');
    expect(captured).toContain('SameSite=Lax');
    expect(captured).not.toContain('Secure');
  });

  it('sets the Secure flag in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { setVerifySkippedCookie } = await import('@/lib/auth/email-verification');
    setVerifySkippedCookie();
    expect(captured).toContain('; Secure');
  });
});
