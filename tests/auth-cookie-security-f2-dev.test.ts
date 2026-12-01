// @vitest-environment jsdom
/**
 * Task 9 (F2) — development flavour.
 *
 * Proves that outside production the session cookie is cleared
 * WITHOUT the Secure flag, so local development over plain http
 * keeps working. See tests/auth-cookie-security-f2.test.ts for the
 * production flavour and the reason this lives in a separate file
 * (@supabase/ssr caches its browser client as a module-level
 * singleton, so one file cannot create both a production and a
 * development client).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createClient } from '@/lib/supabase/client';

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
  delete (document as unknown as Record<string, unknown>).cookie;
  jarInstalled = false;
}

describe('F2 (development) — session cookie removal without Secure', () => {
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

  it('sign-out clears the session cookie without Secure (local http still works)', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const supabase = createClient();
    captured.length = 0;
    document.cookie = `${STORAGE_KEY}=${encodeURIComponent(JSON.stringify(fakeSession()))}`;
    captured.length = 0;
    expect(jar.has(STORAGE_KEY)).toBe(true);

    const { error } = await supabase.auth.signOut();
    expect(error).toBeNull();

    const removal = captured.find(
      (raw) => raw.startsWith(`${STORAGE_KEY}=`) && /max-age=0/i.test(raw)
    );
    expect(removal).toBeDefined();
    expect(removal).toContain('Max-Age=0');
    expect(removal).toContain('SameSite=Lax');
    expect(removal).toContain('Path=/');
    expect(removal).not.toContain('Secure');
    expect(jar.has(STORAGE_KEY)).toBe(false);
  });
});
