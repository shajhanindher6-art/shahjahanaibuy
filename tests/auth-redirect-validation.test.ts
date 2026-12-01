/**
 * Repair Agent A (A9/A12) — safe-redirect validation.
 *
 * The validator decodes FIRST, then re-validates: an encoded slash
 * must not smuggle a bypass past the prefix checks.
 */
import { describe, expect, it } from 'vitest';
import { isSafeRedirectPath } from '@/lib/utils/safe-redirect';

describe('isSafeRedirectPath — decode-then-revalidate (A9)', () => {
  it.each([
    ['/dashboard', true],
    ['/settings/profile', true],
    ['/dashboard?tab=deals', true],
    ['/', true],
  ])('accepts plain same-origin path %s', (value, expected) => {
    expect(isSafeRedirectPath(value)).toBe(expected);
  });

  it.each([
    ['https://evil.example', false],
    ['http://evil.example/x', false],
    ['//evil.com', false],
    ['/\\evil.com', false],
    ['evil.com', false],
    ['', false],
    [null, false],
    [undefined, false],
  ])('rejects %s', (value, expected) => {
    expect(isSafeRedirectPath(value as string | null | undefined)).toBe(expected);
  });

  it('rejects an encoded protocol-relative URL (%2F%2Fevil.com)', () => {
    expect(isSafeRedirectPath('%2F%2Fevil.com')).toBe(false);
  });

  it('rejects a fully encoded absolute URL (%2f%2fevil.com)', () => {
    expect(isSafeRedirectPath('%2f%2fevil.com')).toBe(false);
  });

  it('rejects an encoded backslash start (%2F%5Cevil.com)', () => {
    expect(isSafeRedirectPath('%2F%5Cevil.com')).toBe(false);
  });

  it('rejects encoded control characters (%2Fdashboard%0A)', () => {
    expect(isSafeRedirectPath('/dashboard%0A')).toBe(false);
    expect(isSafeRedirectPath('/dashboard%00')).toBe(false);
  });

  it('rejects a malformed %-escape', () => {
    expect(isSafeRedirectPath('/dashboard%zz')).toBe(false);
    expect(isSafeRedirectPath('/dashboard%')).toBe(false);
  });

  it('accepts a legitimately encoded single slash (%2Fdashboard)', () => {
    // Decodes to the same-origin path /dashboard — not a bypass.
    expect(isSafeRedirectPath('%2Fdashboard')).toBe(true);
  });
});
