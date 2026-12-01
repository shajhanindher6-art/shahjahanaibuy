/**
 * Server-only language resolution (Phase 5.5 Task C, i18n Option A).
 *
 * FIRST-PAINT DECISION — (a) THE SERVER DECIDES THE LOCALE BEFORE
 * FIRST PAINT (see the same note in lib/i18n.ts). The root layout
 * is a server component that already read cookies()/headers(), so
 * resolving the language here needs no middleware and no URL
 * restructuring. Precedence matches the documented auto-detection
 * order (components/region/region-provider.tsx):
 *   (a) saved sb-language cookie — a manual choice, never overridden;
 *   (b) geo-detected country (x-vercel-ip-country) -> language map;
 *   (c) Accept-Language top preference, primary subtag only;
 *   (d) English.
 * Before this change, (b) was dead on Vercel: the layout only
 * passed the cookie, and the provider's client effect returns early
 * whenever the server resolved a country, so a first-time visitor
 * from e.g. Germany or Pakistan always got English chrome until
 * they switched manually. Resolving (b)/(c) here ACTIVATES that
 * documented behaviour on first paint — a first-time geo visitor
 * now sees their mapped language immediately, and the 16 server
 * pages that render headings through tFor() use the same resolved
 * language (via resolveDetectedLanguage() below), so header and
 * page headings agree. A saved cookie still wins over everything.
 *
 * SERVER-ONLY: this module imports next/headers. It must never be
 * imported by a client component (or by lib/i18n.ts, which client
 * components import) — the build fails if it is.
 */

import { cookies, headers } from 'next/headers';
import {
  isSupportedLanguage,
  languageForCountry,
  languageFromBrowserLanguage,
  type Language,
} from './region';
import { loadLocale, type DictKey } from './i18n';

/**
 * Steps (b)–(d): geo country -> language, then Accept-Language,
 * then English. No cookie is read here — the server pages that
 * render headings keep their own `cookies().get('sb-language')`
 * read (pinned by tests/section15-w6c-i18n-metadata.test.ts) and
 * call this only as the fallback, so cookie-first precedence is
 * preserved in exactly one place per page.
 */
export function resolveDetectedLanguage(): Language {
  const geoCountry = headers().get('x-vercel-ip-country');
  if (geoCountry) {
    const geoLanguage = languageForCountry(geoCountry);
    if (geoLanguage !== 'en') return geoLanguage;
    // Geo maps to English (e.g. US/GB/IN): a visitor there may
    // still prefer another language, so fall through to
    // Accept-Language instead of returning English immediately.
  }
  const browserLanguage = languageFromBrowserLanguage(headers().get('accept-language'));
  if (browserLanguage) return browserLanguage;
  return 'en';
}

/** Full server resolution: saved cookie, then detected, then English. */
export function resolveServerLanguage(): Language {
  const saved = cookies().get('sb-language')?.value ?? null;
  if (saved && isSupportedLanguage(saved)) return saved;
  return resolveDetectedLanguage();
}

/**
 * Resolve the language AND load its dictionary, for the root
 * layout: the layout awaits this before rendering, which seeds the
 * server-side registry (so the server pages' synchronous tFor()
 * calls render the right language) and the returned dictionary
 * travels to the client via RegionProvider's initialDictionary prop
 * (so the client's first render matches the server's).
 */
export async function loadServerLocale(): Promise<{
  language: Language;
  dictionary: Record<DictKey, string>;
}> {
  const language = resolveServerLanguage();
  const dictionary = await loadLocale(language);
  return { language, dictionary };
}
