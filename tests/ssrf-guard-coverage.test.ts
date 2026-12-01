/**
 * M-134 gate (Cycle 2, 2026-11-23) — SSRF guard coverage.
 *
 * The M-134 trace found one remaining unguarded server-side
 * outbound fetch: lib/product-translations.ts POSTed the
 * translation provider endpoint (owner-configured env var) with
 * an API key and no SSRF check. The guard lived in
 * services/visual-search.ts as the image-only `isSafePublicImageUrl`;
 * Cycle 2 extracted it verbatim to lib/ssrf-guard.ts as the
 * URL-agnostic `isSafePublicUrl` (+ `isPrivateIpAddress`), kept the
 * image-named exports in visual-search.ts as a re-export/wrapper so
 * existing import sites keep working, and guarded the translation
 * endpoint (fail closed → null + warn, no fetch).
 *
 * Everything else server-side either fetches a fixed vendor host
 * (SerpAPI, Hugging Face, Best Buy, Walmart, WhatsApp, Telegram,
 * open.er-api.com, Turnstile — the URL is a constant, the user
 * value only ever travels as a query parameter) or never fetches
 * (eBay returns null; Apify is behind a kill switch that throws
 * before fetch). Client-side fetches are same-origin /api/...
 * calls. That inventory is recorded in lib/ssrf-guard.ts's header.
 *
 * Tests:
 * 1. isSafePublicUrl unit cases (literal IPs, schemes, DNS failure).
 * 2. The visual-search re-export still behaves identically.
 * 3. Behaviour: translate() with a metadata-IP endpoint returns
 *    null WITHOUT calling fetch; with a public-IP endpoint it
 *    proceeds (mocked fetch).
 * 4. Static: the guard is wired into product-translations.ts and
 *    the extraction is complete (no duplicate guard logic left in
 *    visual-search.ts).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isSafePublicUrl, isPrivateIpAddress } from '@/lib/ssrf-guard';
import {
  isSafePublicImageUrl,
  isPrivateIpAddress as vsIsPrivateIpAddress,
} from '@/services/visual-search';
import { getTranslationProvider } from '@/lib/product-translations';

describe('isSafePublicUrl (lib/ssrf-guard.ts)', () => {
  it('rejects private / loopback / link-local literal IPs', async () => {
    for (const url of [
      'http://127.0.0.1/admin',
      'http://10.0.0.5/',
      'http://192.168.1.1/',
      'http://172.16.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://100.64.0.1/',
    ]) {
      await expect(isSafePublicUrl(url), url).resolves.toBe(false);
    }
  });

  it('accepts public literal IPs', async () => {
    for (const url of ['http://93.184.216.34/', 'http://8.8.8.8/']) {
      await expect(isSafePublicUrl(url), url).resolves.toBe(true);
    }
  });

  it('rejects non-http(s) schemes and malformed URLs', async () => {
    for (const url of ['ftp://93.184.216.34/', 'file:///etc/passwd', 'not a url', '']) {
      await expect(isSafePublicUrl(url), url).resolves.toBe(false);
    }
  });

  it('fails closed on an unresolvable host', async () => {
    await expect(
      isSafePublicUrl('https://nonexistent.invalid.example/')
    ).resolves.toBe(false);
  });

  it('isPrivateIpAddress agrees on both import paths', () => {
    expect(isPrivateIpAddress('127.0.0.1')).toBe(true);
    expect(isPrivateIpAddress('93.184.216.34')).toBe(false);
    expect(vsIsPrivateIpAddress('127.0.0.1')).toBe(true);
    expect(vsIsPrivateIpAddress('93.184.216.34')).toBe(false);
  });

  it('the visual-search wrapper behaves like the guard', async () => {
    await expect(isSafePublicImageUrl('http://169.254.169.254/')).resolves.toBe(false);
    await expect(isSafePublicImageUrl('http://93.184.216.34/')).resolves.toBe(true);
  });
});

describe('translate() SSRF guard (lib/product-translations.ts)', () => {
  const fetchSpy = vi.fn();

  beforeEach(() => {
    fetchSpy.mockReset();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('a metadata-IP endpoint returns null WITHOUT fetching (no API key sent)', async () => {
    vi.stubEnv('TRANSLATION_PROVIDER_ENDPOINT', 'http://169.254.169.254/translate');
    vi.stubEnv('TRANSLATION_PROVIDER_API_KEY', 'secret-key');
    const provider = getTranslationProvider();
    expect(provider).not.toBeNull();
    const result = await provider!.translate('hello', 'ur');
    expect(result).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a loopback endpoint returns null WITHOUT fetching', async () => {
    vi.stubEnv('TRANSLATION_PROVIDER_ENDPOINT', 'http://127.0.0.1:8080/translate');
    vi.stubEnv('TRANSLATION_PROVIDER_API_KEY', 'secret-key');
    const provider = getTranslationProvider();
    const result = await provider!.translate('hello', 'ur');
    expect(result).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a public-IP endpoint still proceeds (mocked fetch)', async () => {
    vi.stubEnv('TRANSLATION_PROVIDER_ENDPOINT', 'http://93.184.216.34/translate');
    vi.stubEnv('TRANSLATION_PROVIDER_API_KEY', 'secret-key');
    fetchSpy.mockResolvedValue({
      ok: true,
      json: async () => ({ translatedText: 'salam' }),
    });
    const provider = getTranslationProvider();
    const result = await provider!.translate('hello', 'ur');
    expect(result).toEqual({ text: 'salam', source: 'auto' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][0]).toBe('http://93.184.216.34/translate');
  });
});

describe('M-134 static wiring', () => {
  it('product-translations.ts guards the endpoint before fetch', () => {
    const src = readFileSync(
      join(process.cwd(), 'lib/product-translations.ts'),
      'utf8'
    );
    expect(src).toContain("import { isSafePublicUrl } from '@/lib/ssrf-guard'");
    expect(src).toContain('if (!(await isSafePublicUrl(config.endpoint)))');
    // The guard sits before the fetch call in the same function.
    expect(
      src.indexOf('isSafePublicUrl(config.endpoint)')
    ).toBeLessThan(src.indexOf('await fetch(config.endpoint'));
  });

  it('the guard lives in lib/ssrf-guard.ts, not duplicated in visual-search.ts', () => {
    const guard = readFileSync(
      join(process.cwd(), 'lib/ssrf-guard.ts'),
      'utf8'
    );
    expect(guard).toContain('export async function isSafePublicUrl');
    expect(guard).toContain('export function isPrivateIpAddress');
    const vs = readFileSync(
      join(process.cwd(), 'services/visual-search.ts'),
      'utf8'
    );
    expect(vs).toContain(
      "import { isPrivateIpAddress, isSafePublicUrl } from '@/lib/ssrf-guard'"
    );
    expect(vs).toContain('export { isPrivateIpAddress, isSafePublicUrl };');
    expect(vs).not.toContain('function isPrivateIpv4Address');
    expect(vs).not.toContain('function isPrivateIpv6Address');
  });

  it('Cycle 7: the translation labels live in a client-safe module (no node: imports)', () => {
    // Regression pin: Cycle 2 wired the SSRF guard (node:dns/promises
    // + node:net) into lib/product-translations.ts, which the product
    // detail CLIENT component imports for the source label — webpack
    // then tried to bundle the Node builtins for the client and the
    // production build failed (UnhandledSchemeError for node: URIs).
    // The pure labels/types moved to lib/product-translations-client.ts
    // (region only, no Node imports) and the client imports from there;
    // the server file re-exports them so server importers are unaffected.
    const client = readFileSync(
      join(process.cwd(), 'lib/product-translations-client.ts'),
      'utf8'
    );
    // Import-scoped checks (the header comment names the Node
    // builtins in prose, so a bare substring check would trip on
    // the comment itself).
    expect(client).not.toMatch(/from\s+['"]node:/);
    expect(client).not.toMatch(/from\s+['"]@\/lib\/ssrf-guard['"]/);
    expect(client).toContain('export function translationSourceLabel');
    expect(client).toContain('export interface ProductTranslation');
    const detail = readFileSync(
      join(process.cwd(), 'components/products/product-detail-client.tsx'),
      'utf8'
    );
    expect(detail).toContain(
      "from '@/lib/product-translations-client'"
    );
    expect(detail).not.toContain(
      "from '@/lib/product-translations'"
    );
    // The server file still guards the endpoint and still re-exports
    // the labels, so the API route + tests keep working unchanged.
    const server = readFileSync(
      join(process.cwd(), 'lib/product-translations.ts'),
      'utf8'
    );
    expect(server).toContain("from './product-translations-client'");
    expect(server).toContain('translationSourceLabel');
  });
});
