/**
 * Phase 5.5 Task C — i18n Option A (per-locale lazy loading).
 *
 * Covers the loader itself: all 20 locale selections, the
 * English-only initial registry (proof the other 19 dictionaries
 * are NOT in the first-paint bundle), missing-translation fallback
 * to English, invalid-locale fallback, language switching, server
 * rendering (renderToStaticMarkup) with a loaded locale and with
 * the English fallback, and the layout / server-page wiring pins.
 * Chunk-load failure is covered separately in
 * tests/phase5-5-i18n-load-failure.test.ts (the ja chunk is mocked
 * to throw there); provider switching + first-render parity live
 * in tests/phase5-5-i18n-provider.test.tsx (jsdom).
 *
 * WS3 pattern: static imports + afterEach quiesce (the registry is
 * reset after every test, so each test starts English-only).
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  getDictionary,
  isLocaleLoaded,
  loadAllLocales,
  loadLocale,
  registerDictionary,
  resetLoadedLocalesForTests,
  tFor,
  type DictKey,
} from '@/lib/i18n';
import { SUPPORTED_LANGUAGES, type Language } from '@/lib/region';

afterEach(() => {
  resetLoadedLocalesForTests();
});

function readSource(rel: string): string {
  return readFileSync(join(process.cwd(), rel), 'utf8');
}

const SERVER_PAGES = [
  'app/page.tsx',
  'app/help/page.tsx',
  'app/products/page.tsx',
  'app/brands/page.tsx',
  'app/tools/budget-finder/page.tsx',
  'app/tools/price-history/page.tsx',
  'app/tools/gift-splitter/page.tsx',
  'app/tools/forecast-explainer/page.tsx',
  'app/tools/currency-converter/page.tsx',
  'app/tools/price-alert-simulator/page.tsx',
  'app/tools/deal-checker/page.tsx',
  'app/tools/landed-cost/page.tsx',
  'app/tools/price-protection/page.tsx',
  'app/tools/emi-calculator/page.tsx',
  'app/tools/coupons-cashback/page.tsx',
];

describe('lazy registry — only English is loaded initially', () => {
  it('starts English-only: no other locale is in the registry before a load', () => {
    expect(isLocaleLoaded('en')).toBe(true);
    for (const lang of SUPPORTED_LANGUAGES) {
      if (lang !== 'en') expect(isLocaleLoaded(lang)).toBe(false);
    }
    // ... so an unloaded language renders the English string, never
    // undefined or a crash.
    expect(tFor('de', 'buy')).toBe('Buy');
    expect(tFor('ja', 'buy')).toBe('Buy');
  });

  it('keeps English synchronously available as the fallback', () => {
    expect(tFor('en', 'buy')).toBe('Buy');
    expect(getDictionary('en').buy).toBe('Buy');
    expect(getDictionary('en').toolHeadingEmiCalculator).toBe('EMI Calculator');
  });
});

describe('all 20 locale selections', () => {
  it('loads every locale on demand with all 168 keys, no more and no fewer', async () => {
    const dicts = await loadAllLocales();
    expect(dicts).toHaveLength(20);
    for (const lang of SUPPORTED_LANGUAGES) {
      expect(isLocaleLoaded(lang)).toBe(true);
      const dict = getDictionary(lang);
      expect(Object.keys(dict).sort()).toHaveLength(168);
      for (const key of Object.keys(dict)) {
        expect(typeof dict[key as DictKey]).toBe('string');
        expect(dict[key as DictKey].length).toBeGreaterThan(0);
      }
      // tFor reads the loaded dictionary, not the fallback.
      expect(tFor(lang, 'buy')).toBe(dict.buy);
    }
  });

  it('gives each locale its real translation (spot-checks, not English)', async () => {
    expect(tFor('de', 'buy')).toBe('Buy'); // not loaded yet: fallback
    await loadLocale('de');
    expect(tFor('de', 'buy')).toBe('Kaufen');
    await loadLocale('ur');
    expect(tFor('ur', 'buy')).toBe('Kharidein');
    await loadLocale('fr');
    expect(tFor('fr', 'buy')).toBe('Acheter');
    await loadLocale('ja');
    expect(tFor('ja', 'buy')).toBe('購入する');
  });
});

describe('missing-translation fallback to English', () => {
  it('falls back to English for a missing key and keeps the other keys translated', async () => {
    const full = await loadLocale('ja');
    const navHomeJa = full.navHome;
    expect(navHomeJa).not.toBe('Home');
    const partial = { ...full } as Record<string, string | undefined>;
    delete partial.buy;
    registerDictionary('ja', partial as Record<DictKey, string>);
    expect(tFor('ja', 'buy')).toBe('Buy');
    expect(tFor('ja', 'navHome')).toBe(navHomeJa);
  });
});

describe('invalid locale fallback', () => {
  it('falls back to English for an unknown code, never throws', async () => {
    expect(tFor('xx' as never, 'buy')).toBe('Buy');
    const loaded = await loadLocale('xx' as never);
    expect(loaded).toBe(getDictionary('en'));
    expect(tFor('xx' as never, 'buy')).toBe('Buy');
    expect(isLocaleLoaded('xx' as never)).toBe(false);
  });
});

describe('language switching', () => {
  it('loads each switched-to locale and caches it (no reload on return)', async () => {
    const deFirst = await loadLocale('de');
    expect(tFor('de', 'buy')).toBe('Kaufen');
    const frFirst = await loadLocale('fr');
    expect(tFor('fr', 'buy')).toBe('Acheter');
    // Back to German: still translated, same cached object.
    expect(tFor('de', 'buy')).toBe('Kaufen');
    expect(await loadLocale('de')).toBe(deFirst);
    expect(await loadLocale('fr')).toBe(frFirst);
    expect(isLocaleLoaded('de')).toBe(true);
    expect(isLocaleLoaded('fr')).toBe(true);
  });
});

describe('server rendering', () => {
  it('renders the loaded locale server-side (renderToStaticMarkup)', async () => {
    await loadLocale('de');
    const html = renderToStaticMarkup(
      createElement('h1', null, tFor('de', 'toolHeadingEmiCalculator'))
    );
    expect(html).toContain('EMI-Rechner');
    expect(html).not.toContain('EMI Calculator');
  });

  it('renders the English fallback server-side when the locale is not loaded', () => {
    const html = renderToStaticMarkup(
      createElement('h1', null, tFor('de', 'toolHeadingEmiCalculator'))
    );
    expect(html).toContain('EMI Calculator');
  });

  it('renders the server-seeded dictionary (registerDictionary) server-side', async () => {
    // What the root layout does: load the locale, hand the
    // dictionary to the provider, which seeds the registry before
    // any child renders.
    const de = await loadLocale('de');
    registerDictionary('de', de);
    const html = renderToStaticMarkup(
      createElement('h1', null, tFor('de', 'toolHeadingEmiCalculator'))
    );
    expect(html).toContain('EMI-Rechner');
  });
});

describe('split wiring — locale modules on disk', () => {
  it('has one locale module per supported language, each exporting its dictionary', () => {
    const dir = join(process.cwd(), 'lib/i18n/locales');
    expect(existsSync(dir)).toBe(true);
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts')).sort();
    expect(files).toEqual([...SUPPORTED_LANGUAGES].sort().map((l) => `${l}.ts`));
    for (const file of files) {
      expect(readFileSync(join(dir, file), 'utf8')).toContain(
        'export const dictionary: Record<DictKey, string>'
      );
    }
  });

  it('no longer carries a static DICTIONARIES record in lib/i18n.ts', () => {
    const src = readSource('lib/i18n.ts');
    expect(src).not.toContain('export const DICTIONARIES');
    expect(src).toContain("import('./i18n/locales/de')");
    expect(src).toContain("import('./i18n/locales/vi')");
  });
});

describe('split wiring — server-resolved first paint', () => {
  it('the root layout awaits the server locale load and passes the dictionary down', () => {
    const layout = readSource('app/layout.tsx');
    expect(layout).toContain('await loadServerLocale()');
    expect(layout).toContain('initialDictionary={initialDictionary}');
    expect(layout).toContain("import { loadServerLocale } from '@/lib/i18n-server'");
  });

  it('every server page resolves its language from the cookie, then the server detection', () => {
    for (const rel of SERVER_PAGES) {
      const src = readSource(rel);
      expect(src, rel).toContain("cookies().get('sb-language')");
      expect(src, rel).toContain('resolveDetectedLanguage()');
    }
  });

  it('the server resolver prefers the saved cookie, then geo, then Accept-Language', () => {
    const src = readSource('lib/i18n-server.ts');
    expect(src).toContain("cookies().get('sb-language')");
    expect(src).toContain("headers().get('x-vercel-ip-country')");
    expect(src).toContain("headers().get('accept-language')");
  });
});

describe('types — Language is unchanged', () => {
  it('still supports exactly the 20 languages', () => {
    const langs: Language[] = SUPPORTED_LANGUAGES;
    expect(langs).toHaveLength(20);
  });
});
