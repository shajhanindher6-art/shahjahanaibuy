/**
 * Phase 5.5 Task C — i18n Option A: dynamic loading failure.
 *
 * The Japanese locale chunk is mocked to throw on import, simulating
 * a chunk that fails to load (bad deploy, blocked CDN, offline).
 * loadLocale() must resolve to English — never reject, never throw —
 * and tFor() must render the English string for that language, so a
 * failed chunk can never crash the page. The failure must also be
 * isolated: other locales still load normally.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getDictionary,
  isLocaleLoaded,
  loadLocale,
  resetLoadedLocalesForTests,
  tFor,
} from '@/lib/i18n';

vi.mock('@/lib/i18n/locales/ja', () => {
  throw new Error('simulated chunk load failure');
});

afterEach(() => {
  resetLoadedLocalesForTests();
});

describe('locale chunk load failure', () => {
  it('falls back to English when the chunk fails to load, never throws', async () => {
    let loaded: Record<string, string> | undefined;
    await expect(
      loadLocale('ja').then((dict) => {
        loaded = dict;
      })
    ).resolves.toBeUndefined();
    expect(loaded).toBe(getDictionary('en'));
    expect(tFor('ja', 'buy')).toBe('Buy');
    expect(tFor('ja', 'navHome')).toBe('Home');
  });

  it('caches the English fallback: a second load does not re-throw', async () => {
    const first = await loadLocale('ja');
    expect(first).toBe(getDictionary('en'));
    const second = await loadLocale('ja');
    expect(second).toBe(getDictionary('en'));
    expect(tFor('ja', 'buy')).toBe('Buy');
  });

  it('isolates the failure: other locales still load normally', async () => {
    await loadLocale('ja');
    expect(tFor('ja', 'buy')).toBe('Buy');
    const de = await loadLocale('de');
    expect(de.buy).toBe('Kaufen');
    expect(tFor('de', 'buy')).toBe('Kaufen');
    expect(isLocaleLoaded('de')).toBe(true);
  });
});
