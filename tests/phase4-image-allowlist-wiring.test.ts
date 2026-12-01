/**
 * Phase 4 (Audit 3) — image URL validation choke-point tests.
 *
 * Pins the hardened canonical validator (`lib/image-url.ts`) and
 * the scheme/IP-aware allowlist (`lib/image-allowlist.ts`):
 * - https ONLY for stored images (http: is a downgrade risk).
 * - IP-literal hosts rejected outright (private, loopback,
 *   link-local AND public — an IP is never a merchant CDN host,
 *   and a private IP would become a server-side request).
 * - The allowlist is scheme-aware AND IP-aware: a listed host
 *   does not authorize an http:/ftp: URL or an IP-literal URL.
 * - The CJ feed + quality-scorer copies delegate to the canonical
 *   validator (one rule everywhere).
 *
 * No network, no DB, no env dependency (allowlist lists are
 * passed explicitly).
 */

import { describe, it, expect } from 'vitest';
import { validateImageUrl } from '@/lib/image-url';
import { isAllowedImageHost } from '@/lib/image-allowlist';
import { isValidImageUrl as cjIsValidImageUrl } from '@/lib/offers/cj-feed-transform';
import { isValidImageUrl as scoreIsValidImageUrl } from '@/services/product-quality-score';

const ALLOWED = ['i.ebayimg.com', 'cdn.example.com'];

describe('validateImageUrl — https-only + IP rejection (Audit 3)', () => {
  it('accepts a public https host', () => {
    expect(validateImageUrl('https://i.ebayimg.com/x.jpg').valid).toBe(true);
    expect(validateImageUrl('https://cdn.example.com:8443/a.jpg').valid).toBe(true);
  });

  it('rejects http: even on a fine host', () => {
    expect(validateImageUrl('http://cdn.example.com/a.jpg').valid).toBe(false);
    expect(validateImageUrl('http://i.ebayimg.com/x.jpg').valid).toBe(false);
  });

  it('rejects every IP-literal host', () => {
    for (const bad of [
      'https://192.168.1.1/x.jpg',
      'https://127.0.0.1/x.jpg',
      'https://10.0.0.5/x.jpg',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/x.jpg',
      'https://8.8.8.8/x.jpg',
    ]) {
      const out = validateImageUrl(bad);
      expect(out.valid).toBe(false);
      expect(out.reason).toContain('IP-literal');
    }
  });

  it('rejects unsafe schemes, credentials, relative and over-long URLs', () => {
    for (const bad of [
      'data:image/png;base64,iVBORw0KGgo=',
      'javascript:alert(1)',
      'blob:https://cdn.example.com/123',
      'ftp://cdn.example.com/x.jpg',
      'https://user:pass@cdn.example.com/x.jpg',
      '//cdn.example.com/x.jpg',
      '/images/x.jpg',
      `https://cdn.example.com/${'a'.repeat(2049)}`,
    ]) {
      expect(validateImageUrl(bad).valid).toBe(false);
    }
  });
});

describe('isAllowedImageHost — scheme + IP aware (Audit 3)', () => {
  it('allows a listed https host (exact, case/port-insensitive)', () => {
    expect(isAllowedImageHost('https://i.ebayimg.com/x.jpg', ALLOWED)).toBe(true);
    expect(isAllowedImageHost('https://I.EBAYIMG.COM/x.jpg', ALLOWED)).toBe(true);
    expect(isAllowedImageHost('https://i.ebayimg.com:8443/x.jpg', ALLOWED)).toBe(true);
  });

  it('rejects unlisted, subdomain and suffix-trick hosts', () => {
    expect(isAllowedImageHost('https://evil.example.com/x.jpg', ALLOWED)).toBe(false);
    expect(isAllowedImageHost('https://cdn.example.com.evil.com/x.jpg', ALLOWED)).toBe(false);
    expect(isAllowedImageHost('https://example.com.evil.com/x.jpg', ALLOWED)).toBe(false);
    expect(isAllowedImageHost('https://sub.cdn.example.com/x.jpg', ALLOWED)).toBe(false);
  });

  it('rejects http:/ftp: URLs even on a listed host', () => {
    expect(isAllowedImageHost('http://cdn.example.com/x.jpg', ALLOWED)).toBe(false);
    expect(isAllowedImageHost('ftp://cdn.example.com/x.jpg', ALLOWED)).toBe(false);
  });

  it('rejects IP-literal hosts even when literally listed', () => {
    expect(isAllowedImageHost('https://192.168.1.1/x.jpg', ['192.168.1.1'])).toBe(false);
    expect(isAllowedImageHost('https://127.0.0.1/x.jpg', ['127.0.0.1'])).toBe(false);
  });

  it('rejects everything when no hosts are configured (fail-closed)', () => {
    expect(isAllowedImageHost('https://cdn.example.com/x.jpg', [])).toBe(false);
    expect(isAllowedImageHost('https://cdn.example.com/x.jpg')).toBe(false);
  });
});

describe('duplicate validators delegate to the canonical one (Audit 3)', () => {
  it('the CJ feed validator rejects what the canonical validator rejects (http allowed for feed data only)', () => {
    expect(cjIsValidImageUrl('https://i.ebayimg.com/x.jpg')).toBe(true);
    // Feed rows commonly carry http: image links (Google's sample
    // feed does); the transform drops the whole row on an invalid
    // image, so http is accepted HERE — the storage/render gates
    // enforce https later. Still rejected: unsafe hosts, any scheme.
    expect(cjIsValidImageUrl('http://i.ebayimg.com/x.jpg')).toBe(true);
    expect(cjIsValidImageUrl('http://localhost/x.jpg')).toBe(false);
    expect(cjIsValidImageUrl('https://user:pass@i.ebayimg.com/x.jpg')).toBe(false);
    expect(cjIsValidImageUrl('https://192.168.1.1/x.jpg')).toBe(false);
    expect(cjIsValidImageUrl('https://localhost/x.jpg')).toBe(false);
    expect(cjIsValidImageUrl(null)).toBe(false);
  });

  it('the quality scorer agrees with the storage validator', () => {
    expect(scoreIsValidImageUrl('https://i.ebayimg.com/x.jpg')).toBe(true);
    // Used to score 67/100 for any http(s) URL, including localhost.
    expect(scoreIsValidImageUrl('http://localhost/x.jpg')).toBe(false);
    expect(scoreIsValidImageUrl('https://192.168.1.1/x.jpg')).toBe(false);
  });
});
