/**
 * Cycle 4 (M-55) — duplicate-click prevention on the click path.
 *
 * A repeat of the same IP + user-agent + target URL inside 60s
 * is not stored again in affiliate_geo_clicks. The redirect /
 * beacon response is unaffected — only the duplicate INSERT is
 * skipped. The fingerprint is a one-way SHA-256 hash held in
 * memory only; no IP, user agent, or user id is stored.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

import {
  CLICK_DEDUPE_WINDOW_MS,
  buildClickFingerprint,
  clearClickDedupe,
  isDuplicateClick,
  recordClickDedupe,
} from '@/lib/click-dedupe';

const fakeDb = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/supabase/service', () => ({
  createSupabaseServiceClient: () => ({
    from: (_table: string) => ({
      insert: async (row: Record<string, unknown>) => {
        fakeDb.rows.push(row);
        return { error: null };
      },
    }),
  }),
}));

import { GET } from '@/app/go/route';

beforeEach(() => {
  fakeDb.rows.length = 0;
  clearClickDedupe();
});

describe('buildClickFingerprint / isDuplicateClick / recordClickDedupe', () => {
  it('is stable for the same click and differs across IP, UA, and target', () => {
    const a = buildClickFingerprint('203.0.113.1', 'Mozilla/5.0', 'https://www.amazon.com/s?k=x');
    const b = buildClickFingerprint('203.0.113.1', 'Mozilla/5.0', 'https://www.amazon.com/s?k=x');
    expect(a).toBe(b);
    expect(a).toHaveLength(64);
    expect(buildClickFingerprint('203.0.113.2', 'Mozilla/5.0', 'https://www.amazon.com/s?k=x')).not.toBe(a);
    expect(buildClickFingerprint('203.0.113.1', 'Other/1.0', 'https://www.amazon.com/s?k=x')).not.toBe(a);
    expect(buildClickFingerprint('203.0.113.1', 'Mozilla/5.0', 'https://www.amazon.com/s?k=y')).not.toBe(a);
  });

  it('is not a duplicate before recording, is one after, and expires after the window', () => {
    const fp = buildClickFingerprint('203.0.113.1', 'UA', 'https://www.amazon.com/s?k=x');
    const now = 1_000_000;
    expect(isDuplicateClick(fp, now)).toBe(false);
    recordClickDedupe(fp, now);
    expect(isDuplicateClick(fp, now + 1000)).toBe(true);
    expect(isDuplicateClick(fp, now + CLICK_DEDUPE_WINDOW_MS)).toBe(false);
    expect(isDuplicateClick(fp, now + CLICK_DEDUPE_WINDOW_MS + 1)).toBe(false);
  });

  it('clearClickDedupe resets the window', () => {
    const fp = buildClickFingerprint('203.0.113.1', 'UA', 'https://www.amazon.com/s?k=x');
    recordClickDedupe(fp);
    expect(isDuplicateClick(fp)).toBe(true);
    clearClickDedupe();
    expect(isDuplicateClick(fp)).toBe(false);
  });
});

describe('GET /go — duplicate clicks are not stored twice (M-55)', () => {
  function goRequest(url: string): NextRequest {
    return new NextRequest(url, {
      headers: {
        'x-real-ip': '203.0.113.99',
        'user-agent': 'TestAgent/1.0',
      },
    });
  }

  it('stores the first click, skips the repeat inside the window, still redirects both', async () => {
    const url = 'http://localhost/go?u=https%3A%2F%2Fwww.amazon.com%2Fs%3Fk%3Dmacbook';
    const first = await GET(goRequest(url));
    expect(first.status).toBe(302);
    const second = await GET(goRequest(url));
    expect(second.status).toBe(302);
    expect(second.headers.get('location')).toBe('https://www.amazon.com/s?k=macbook');
    expect(fakeDb.rows).toHaveLength(1);
  });

  it('stores a click to a different target from the same browser', async () => {
    const first = await GET(
      goRequest('http://localhost/go?u=https%3A%2F%2Fwww.amazon.com%2Fs%3Fk%3Da')
    );
    const second = await GET(
      goRequest('http://localhost/go?u=https%3A%2F%2Fwww.amazon.com%2Fs%3Fk%3Db')
    );
    expect(first.status).toBe(302);
    expect(second.status).toBe(302);
    expect(fakeDb.rows).toHaveLength(2);
  });
});
