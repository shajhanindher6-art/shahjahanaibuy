/**
 * Client-safe product-translation labels + types (Cycle 7, 2026-11-23).
 *
 * Split out of lib/product-translations.ts, which is server-only: it
 * imports the SSRF guard (lib/ssrf-guard.ts → node:dns/promises +
 * node:net for DNS resolution), and Node builtins cannot be bundled
 * into a client component. The product detail client
 * (components/products/product-detail-client.tsx) needs only the
 * source label + the translation type, so those live here — this
 * file imports nothing but lib/region (pure data, no Node builtins).
 * The server file re-exports everything below, so existing server
 * importers (app/api/v1/translations/route.ts, tests) keep working
 * unchanged.
 *
 * RULE: never import anything Node-only (node:*, lib/ssrf-guard.ts,
 * lib/supabase/*, server env) from this file — the build fails on
 * the client bundle if you do. Pinned by
 * tests/ssrf-guard-coverage.test.ts.
 */
import { SUPPORTED_LANGUAGES, type Language } from '@/lib/region';

export type TranslationField = 'name' | 'description';

export type TranslationSource = 'professional' | 'community-verified' | 'auto';

export interface ProductTranslation {
  productId: string;
  language: Language;
  field: TranslationField;
  text: string;
  source: TranslationSource;
}

/** Languages a description can be translated into (English is the source). */
export const TRANSLATABLE_LANGUAGES: Language[] = SUPPORTED_LANGUAGES.filter(
  (code) => code !== 'en'
);

export function isTranslatableLanguage(value: string): value is Language {
  return (TRANSLATABLE_LANGUAGES as string[]).includes(value);
}

/**
 * UI label for a translation's source. Machine output is always
 * called out as auto-translated — never "verified" or "perfect".
 */
export function translationSourceLabel(source: TranslationSource): string {
  switch (source) {
    case 'professional':
      return 'Professionally translated';
    case 'community-verified':
      return 'Community translation, verified by SmartBuy';
    case 'auto':
      return 'Auto-translated — may contain errors';
  }
}
