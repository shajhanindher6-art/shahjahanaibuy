// @vitest-environment jsdom
/**
 * Task 9 (F2) — authentication cookie security, behavioural tests
 * (production flavour).
 *
 * The configuration (Secure in production, SameSite=Lax, Path=/, no
 * domain, no httpOnly, no maxAge override) is asserted at source
 * level in tests/auth-cookie-options.test.ts (B3, extended in Task 9).
 * This file proves the behaviour with the REAL @supabase/ssr 0.12.7
 * browser client — no mock of the library:
 *
 * - A fake session is pre-populated in a capturing `document.cookie`
 *   jar (the jar records every serialized Set-Cookie string, so the
 *   attributes are observable — plain `document.cookie` reads hide
 *   them). `signOut()` then removes the session, and the captured
 *   removal string must carry `Max-Age=0` plus the production
 *   attributes (`Secure`, `SameSite=Lax`, `Path=/`) — the library
 *   merges the app's `cookieOptions` into every set AND every
 *   removal (verified in the installed cookies.js).
 * - `getSession()` reads the pre-populated cookie back, proving the
 *   session persists through the browser client — which is exactly
 *   why `httpOnly` must stay false (the browser client reads
 *   `document.cookie`; an httpOnly session cookie would make the
 *   app see every user as signed out).
 *
 * The development flavour (no `Secure` outside production) lives in
 * tests/auth-cookie-security-f2-dev.test.ts — a separate file, because
 * @supabase/ssr caches its browser client as a module-level
 * singleton, so one file cannot create a production client and a
 * development client in the same jsdom. One NODE_ENV per file mirrors
 * one NODE_ENV per deployment.
 *
 * Source-level guards (no broad domain; the Task 8 recovery marker
 * unchanged; the verify-skipped cookie unchanged) live in the same
 * file so a future edit cannot silently weaken them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@/lib/supabase/client';

// Storage key for the test env URL (https://placeholder.supabase.co):
// supabase-js derives `sb-<first hostname label>-auth-token`.
const STORAGE_KEY = 'sb-placeholder-auth-token';

function fakeSession() {
  return {
    access_token: 'fake-access-token',
    refresh_token: 'fake-refresh-token',
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    expires_in: 3600,
    token_type: 'bearer',
    user: {
      id: 'user-1',
      aud: 'authenticated',
      role: 'authenticated',
      email: 'test@example.com',
    },
  };
}

// --- Capturing document.cookie jar ---------------------------------------
// jsdom's document.cookie hides attributes on read, so the jar records
// every serialized write (name=value; attributes) for assertion while
// still behaving like a real cookie store for reads.
const jar = new Map<string, string>();
const captured: string[] = [];
let jarInstalled = false;

function installJar() {
  jar.clear();
  captured.length = 0;
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () =>
      [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; '),
    set: (raw: string) => {
      captured.push(raw);
      const [pair, ...attrs] = raw.split(';').map((part) => part.trim());
      const eq = pair.indexOf('=');
      if (eq === -1) return;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      const maxAgeAttr = attrs.find((attr) => attr.toLowerCase().startsWith('max-age='));
      const maxAge = maxAgeAttr ? Number(maxAgeAttr.split('=')[1]) : null;
      if (value === '' || (maxAge !== null && maxAge <= 0)) {
        jar.delete(name);
      } else {
        jar.set(name, value);
      }
    },
  });
  jarInstalled = true;
}

function uninstallJar() {
  if (!jarInstalled) return;
  // Deleting the own property restores jsdom's prototype accessor.
  delete (document as unknown as Record<string, unknown>).cookie;
  jarInstalled = false;
}

function seedSessionCookie() {
  captured.length = 0;
  document.cookie = `${STORAGE_KEY}=${encodeURIComponent(JSON.stringify(fakeSession()))}`;
  captured.length = 0;
}

function removalFor(name: string): string | undefined {
  return captured.find(
    (raw) => raw.startsWith(`${name}=`) && /max-age=0/i.test(raw)
  );
}

const root = process.cwd();
function read(rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

describe('F2 — session cookie removal carries the production attributes', () => {
  beforeEach(() => {
    installJar();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => '',
        headers: new Headers(),
      }))
    );
  });

  afterEach(() => {
    uninstallJar();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('production: sign-out clears the session cookie with Secure, SameSite=Lax, Path=/, Max-Age=0', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const supabase = createClient();
    seedSessionCookie();
    expect(jar.has(STORAGE_KEY)).toBe(true);

    const { error } = await supabase.auth.signOut();
    expect(error).toBeNull();

    const removal = removalFor(STORAGE_KEY);
    expect(removal).toBeDefined();
    expect(removal).toContain('Max-Age=0');
    expect(removal).toContain('Secure');
    expect(removal).toContain('SameSite=Lax');
    expect(removal).toContain('Path=/');
    // The cookie is gone from the jar (deletion worked, not just written).
    expect(jar.has(STORAGE_KEY)).toBe(false);
    const { data } = await supabase.auth.getSession();
    expect(data.session).toBeNull();
  });
});

describe('F2 — session persistence through the browser client', () => {
  beforeEach(() => {
    installJar();
  });

  afterEach(() => {
    uninstallJar();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('getSession reads the session back from the cookie (httpOnly must stay false)', async () => {
    const supabase = createClient();
    seedSessionCookie();
    const { data, error } = await supabase.auth.getSession();
    expect(error).toBeNull();
    expect(data.session?.user.id).toBe('user-1');
    expect(data.session?.access_token).toBe('fake-access-token');
  });
});

describe('F2 — no broad cookie domain in any auth cookie path', () => {
  const AUTH_COOKIE_FILES = [
    'lib/supabase/client.ts',
    'lib/supabase/server.ts',
    'lib/supabase/middleware.ts',
    'lib/auth/recovery-marker.ts',
    'lib/auth/email-verification.ts',
    'app/auth/callback/route.ts',
    'app/api/v1/auth/recovery/complete/route.ts',
  ];

  it.each(AUTH_COOKIE_FILES)('%s sets no cookie domain (host-only)', (rel) => {
    const src = read(rel);
    // `domain:` as a cookie option (not the word "domain" in prose).
    expect(src).not.toMatch(/domain\s*:/);
  });

  it('no auth cookie path sets a Domain attribute at all', () => {
    for (const rel of AUTH_COOKIE_FILES) {
      const src = read(rel);
      expect(src).not.toContain('Domain=');
    }
  });
});

describe('F2 — Task 8 recovery marker unchanged', () => {
  it('keeps httpOnly + Secure-in-production + SameSite=Lax + Path=/ + 15-minute maxAge', () => {
    const src = read('lib/auth/recovery-marker.ts');
    expect(src).toContain('httpOnly: true');
    expect(src).toContain("secure: process.env.NODE_ENV === 'production'");
    expect(src).toContain("sameSite: 'lax'");
    expect(src).toContain("path: '/'");
    expect(src).toContain('RECOVERY_MARKER_TTL_SECONDS = 15 * 60');
  });
});

describe('F2 — verify-skipped cookie unchanged', () => {
  it('keeps Secure in production, path /, 7-day max-age, SameSite=Lax', () => {
    const src = read('lib/auth/email-verification.ts');
    expect(src).toContain("process.env.NODE_ENV === 'production' ? '; Secure' : ''");
    expect(src).toContain('SameSite=Lax');
    expect(src).toContain('VERIFY_SKIP_COOKIE_MAX_AGE_SECONDS');
  });
});
