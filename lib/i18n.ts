/**
 * Multi-language dictionary: 20 UI languages (Option 4 Part 1 +
 * S5#12, 2026-11-10).
 *
 * LIMIT (deliberate, stated to the user): only the strings listed
 * here are translated — header nav, hero, search placeholder, Buy /
 * Where to Buy / stock labels, the region banner, and (Section 13
 * Phase 1) the footer group titles/tagline, the newsletter heading
 * and the homepage section headings, plus (Section 14) the footer
 * link labels, the tools-hub chrome and 12 page headings. ALL other
 * page content stays English. This is not full-page translation;
 * product descriptions, reviews, deal copy and dashboard text are
 * English until a full i18n pass is done; Section 15 (C3) translated
 * the 25 tool headings, dashboard headings/empty states and the
 * product-detail section headings. Tool names/descriptions
 * on the tools hub stay English (I-4 is hub chrome only).
 *
 * TRANSLATION QUALITY (honest): the original 8 languages are
 * functional chrome strings written for this feature, not
 * professionally reviewed copy. The 12 S5#12 languages (ar, zh, ja,
 * ko, hi, bn, nl, sv, pl, ru, id, vi) are machine translations and
 * are labelled "auto-translated" in the UI — see
 * lib/region.ts AUTO_TRANSLATED_LANGUAGES. Human review follows the
 * checklist in docs/translation-qa-checklist.md (Cycle 5, M-111 —
 * Urdu first); the label stays until a language's review is signed
 * off there.
 *
 * AUTO-DETECTION (Option 4 Part 1, replacing the old
 * "never auto-switch" rule): on first visit the UI language is
 * resolved in this order — (a) saved choice in localStorage
 * 'sb-language' (never overridden by detection), (b) geo-detected
 * country → language map (lib/region.ts COUNTRY_LANGUAGE),
 * (c) browser navigator.language primary subtag mapped into the
 * supported set, (d) English. A manual Country Switcher choice
 * never forces a language change; language is only changed by
 * detection (first visit, no saved choice) or by the header
 * Language Switcher, which persists to 'sb-language'.
 *
 * TRANSLATION QUALITY (honest): these are functional chrome
 * strings written for this feature, not professionally reviewed
 * copy. Short labels may read slightly formally in some languages.
 *
 * KEY PARITY: every language must define all 168 DictKeys, no
 * more and no fewer (scripted check). Section 12 added navTools,
 * navSearch, navDeals, navCompare, navBrands for the header nav;
 * the 12 machine-translated languages carry machine translations
 * of those five keys too, under the same auto-translated label.
 * Section 13 added 15 Phase 1 keys (footer group titles/tagline,
 * newsletter heading, homepage section headings) the same way.
 * Section 14 added 59 keys the same way: 35 footer link labels
 * (I-2), 12 tools-hub strings (I-4) and 12 page headings (I-5).
 * Six footer labels reuse existing nav keys (Features, Pricing,
 * How It Works, Deals, Compare, Brands) instead of duplicating
 * them; Pricing / Platforms / Help Center headings reuse
 * navPricing / footerLinkPlatforms / footerLinkHelpCenter.
 * Section 15 (C3) added 63 keys the same way: 25 tool headings,
 * 6 shared labels, 24 dashboard strings and 8 product-detail
 * section headings. Section 16 deleted 6 dead keys (166) and added
 * 1 (toolHeadingCouponsCashback, for the coupons tool) → 167.
 * NOTE: the Section 16 task brief said the final count would be
 * 168, but that is an arithmetic slip in the brief: 172 − 6 dead
 * keys + 1 new key = 167, not 168. 167 is the verified count.
 * Overnight mission (B5, 2026-11-24) re-added bannerDetected —
 * restoring the pre-Section-16 strings verbatim from git history
 * (ca6dd62) and wiring bannerText() back to the dictionary — so
 * the count is 168 again.
 * heroSubtitle is the SINGLE source of truth for the hero
 * subtitle (Section 14, I-1): the honest strings that used to
 * live duplicated in components/home/hero-copy.tsx now live here
 * and the component renders tFor(language, 'heroSubtitle').
 * Section 16 deleted six dead keys (bannerDetected,
 * bannerOfferUrdu, languageEnglish, languageRomanUrdu,
 * dashGettingStarted, dashDropsToWatch): none was rendered
 * anywhere. Overnight mission (B5, 2026-11-24) restored
 * bannerDetected only: the other five stay deleted, and the
 * banner sentence is translated again via bannerText() below —
 * Section 16's English-only template was a real regression for
 * the other 19 languages.
 *
 * RTL (S5#12, corrected Section 14, I-3): Arabic ('ar') is
 * right-to-left. The root layout (app/layout.tsx) sets dir="rtl"
 * from the saved sb-language cookie, and app/globals.css carries
 * the RTL note. Roman Urdu ('ur') is Latin-script and stays LTR.
 * Live language switching DOES flip dir instantly: the
 * RegionProvider (components/region/region-provider.tsx) sets
 * document.documentElement.lang AND .dir in its [language] effect
 * — the older note claiming dir flipped only on the next load was
 * out of date and is removed here. dirForLanguage() below (backed
 * by lib/region.ts isRtlLanguage) is the single source of truth
 * for that mapping; use it instead of re-deriving rtl-ness.
 */


export type DictKey =
  | 'navHome'
  | 'navFeatures'
  | 'navHowItWorks'
  | 'navPricing'
  | 'navSignIn'
  | 'navGetStarted'
  | 'navDashboard'
  | 'navTools'
  | 'navSearch'
  | 'navDeals'
  | 'navCompare'
  | 'navBrands'
  | 'heroBadge'
  | 'heroTitleA'
  | 'heroTitleB'
  | 'heroTitleC'
  | 'heroSubtitle'
  | 'heroCtaStart'
  | 'heroCtaSearch'
  | 'heroNoCard'
  | 'heroFreeForever'
  | 'searchPlaceholder'
  | 'buy'
  | 'whereToBuy'
  | 'inStock'
  | 'outOfStock'
  | 'noListings'
  | 'bannerDetected'
  | 'bannerChange'
  | 'bannerDismiss'
  | 'footerProduct'
  | 'footerCompany'
  | 'footerResources'
  | 'footerTransparency'
  | 'footerLegal'
  | 'footerTagline'
  | 'newsletterHeading'
  | 'homeFeaturedHeading'
  | 'homeFeaturesHeading'
  | 'homeToolsHeading'
  | 'homeToolsMoreHeading'
  | 'homeHowItWorksHeading'
  | 'homeTestimonialsHeading'
  | 'homeCtaHeading'
  | 'homeCtaSubheading'
  | 'footerLinkAiTools'
  | 'footerLinkPlatforms'
  | 'footerLinkCategories'
  | 'footerLinkScanProduct'
  | 'footerLinkEvents'
  | 'footerLinkBundles'
  | 'footerLinkGiftFinder'
  | 'footerLinkTrackPrice'
  | 'footerLinkAbout'
  | 'footerLinkContact'
  | 'footerLinkPress'
  | 'footerLinkChangelog'
  | 'footerLinkPrivacyPolicy'
  | 'footerLinkBlog'
  | 'footerLinkDocumentation'
  | 'footerLinkSupport'
  | 'footerLinkHelpCenter'
  | 'footerLinkCreatorStorefronts'
  | 'footerLinkMobileApp'
  | 'footerLinkPartners'
  | 'footerLinkReferrals'
  | 'footerLinkP2pMatch'
  | 'footerLinkWidgets'
  | 'footerLinkBrowserExtension'
  | 'footerLinkBookmarklet'
  | 'footerLinkComingSoon'
  | 'footerLinkMethodology'
  | 'footerLinkAffiliateDisclosure'
  | 'footerLinkPriceIndex'
  | 'footerLinkMarketReports'
  | 'footerLinkSustainability'
  | 'footerLinkStatus'
  | 'footerLinkApiDocs'
  | 'footerLinkLiveShopping'
  | 'footerLinkWarrantyPlans'
  | 'footerLinkTermsOfService'
  | 'footerLinkCookiePolicy'
  | 'toolsHubTitle'
  | 'toolsHubIntro'
  | 'toolsHubGroupEveryday'
  | 'toolsHubGroupMoney'
  | 'toolsHubGroupTrust'
  | 'toolsHubGroupFuture'
  | 'toolsHubNew'
  | 'toolsHubOpenTool'
  | 'toolsHubBlockedNote'
  | 'toolsHubComingNext'
  | 'toolsHubComingNextText'
  | 'toolsHubSeeRoadmap'
  | 'pageHeadingSearch'
  | 'pageHeadingDeals'
  | 'pageHeadingCompare'
  | 'pageHeadingBrands'
  | 'pageHeadingCategories'
  | 'pageHeadingEvents'
  | 'pageHeadingBundles'
  | 'pageHeadingGifts'
  | 'pageHeadingBlog'
  | 'pageHeadingFaq'
  | 'pageHeadingAbout'
  | 'pageHeadingContact'
  | 'toolHeadingBestTime'
  | 'toolHeadingBudgetFinder'
  | 'toolHeadingCurrencyConverter'
  | 'toolHeadingCouponsCashback'
  | 'toolHeadingDealChecker'
  | 'toolHeadingEcoCoach'
  | 'toolHeadingEmiCalculator'
  | 'toolHeadingExpenseTracker'
  | 'toolHeadingForecastExplainer'
  | 'toolHeadingFutureYou'
  | 'toolHeadingGiftSplitter'
  | 'toolHeadingHelpMeChoose'
  | 'toolHeadingLandedCost'
  | 'toolHeadingListOptimizer'
  | 'toolHeadingMonthlyPlanner'
  | 'toolHeadingPriceAlertSimulator'
  | 'toolHeadingPriceDropDigest'
  | 'toolHeadingPriceHistory'
  | 'toolHeadingPriceProtection'
  | 'toolHeadingProductQa'
  | 'toolHeadingSavingsDashboard'
  | 'toolHeadingSmartHomeAgent'
  | 'toolHeadingStoreFinder'
  | 'toolHeadingSubscriptionManager'
  | 'toolHeadingTradeInFinder'
  | 'toolHeadingWarrantyHelper'
  | 'commonCancel'
  | 'commonSave'
  | 'commonSeeAll'
  | 'commonTryAgain'
  | 'commonRemove'
  | 'commonPriceNotListed'
  | 'dashAlertHealth'
  | 'dashBuyListEmpty'
  | 'dashNoSavings'
  | 'dashNoPriceDrops'
  | 'dashNoUpcomingDeals'
  | 'dashNoDropsSimulated'
  | 'dashListsAtAGlance'
  | 'dashNoProtectionWatches'
  | 'dashAiAssistant'
  | 'dashDownloadData'
  | 'dashDeleteAccount'
  | 'dashYourDigest'
  | 'dashWeeklyDigest'
  | 'dashAddFromStore'
  | 'dashNoTrackedProducts'
  | 'dashPushSelfTest'
  | 'dashRecentActivity'
  | 'dashReferralLink'
  | 'dashSavingsHistory'
  | 'dashTechBudget'
  | 'dashYourWatchedPrices'
  | 'dashWebhookAlerts'
  | 'productAiSummary'
  | 'productPros'
  | 'productCons'
  | 'productAlternatives'
  | 'productPriceHistory'
  | 'productPriceDropPrediction'
  | 'productReviews'
  | 'productSpecifications';
/**
 * Phase 5.5 Task C — i18n Option A: per-locale lazy loading.
 *
 * FIRST-PAINT DECISION — (a) THE SERVER DECIDES THE LOCALE BEFORE
 * FIRST PAINT. The root layout (app/layout.tsx, a server component)
 * already read the sb-language cookie and the Vercel geo header on
 * the server and passed the result down as RegionProvider props, so
 * no middleware or URL restructuring was needed: lib/i18n-server.ts
 * now resolves the language server-side (saved sb-language cookie,
 * then geo country -> language, then Accept-Language, then English)
 * and the layout awaits loadLocale() for that language before it
 * renders, then hands the loaded dictionary to the client through
 * RegionProvider's initialDictionary prop. Server and client first
 * renders therefore use the same strings — no flicker and no
 * hydration mismatch for any visitor the server can resolve.
 *
 * RESIDUAL FLICKER (honest): a visitor whose language is only
 * knowable client-side still sees English on first paint and the
 * detected language after load — (i) a language saved in
 * localStorage before the sb-language cookie existed (the provider
 * heals the cookie on that visit, so the NEXT visit is
 * server-resolved), (ii) a visitor with no geo header and no
 * matching Accept-Language whose language comes only from
 * navigator.language / the ipwho.is lookup. A manual language
 * switch after load also shows English until that locale's chunk
 * arrives (one dynamic import, then the provider re-renders).
 * Nothing in this change claims those cases are flicker-free.
 *
 * HOW LOADING WORKS: the 20 dictionaries used to live here as one
 * static DICTIONARIES record (200,234 bytes), which webpack bundled
 * into every public page's first-paint JS (chunk 8922…,
 * 175,388 bytes raw / 50,497 bytes gzip in the Phase 5.4 baseline
 * build). They now live in lib/i18n/locales/<lang>.ts — one file
 * per language, byte-identical strings, 168 keys each. Only English
 * is statically imported (it is the synchronous fallback); the
 * other 19 load through dynamic import() below, so webpack emits
 * one chunk per locale and a route ships only the active locale
 * (+ English). tFor() keeps its synchronous signature and reads
 * from the in-memory registry below, falling back to English for
 * any language (or key) not loaded yet — a chunk that fails to
 * load resolves to English, never a crash.
 *
 * KEY PARITY is unchanged: 20 languages x 168 keys, every value a
 * non-empty string (tests/i18n-20-languages.test.ts). No key was
 * removed or renamed in the split — the locale files were generated
 * mechanically from the old DICTIONARIES literal and verified to
 * reproduce it exactly.
 */

import { SUPPORTED_LANGUAGES, isRtlLanguage, type Language } from './region';
import { dictionary as englishDictionary } from './i18n/locales/en';

type LocaleModule = { dictionary: Record<DictKey, string> };

/** One dynamic import per locale — webpack emits one chunk each. */
const LOCALE_LOADERS: Record<Language, () => Promise<LocaleModule>> = {
  en: () => import('./i18n/locales/en'),
  ur: () => import('./i18n/locales/ur'),
  de: () => import('./i18n/locales/de'),
  fr: () => import('./i18n/locales/fr'),
  es: () => import('./i18n/locales/es'),
  it: () => import('./i18n/locales/it'),
  pt: () => import('./i18n/locales/pt'),
  tr: () => import('./i18n/locales/tr'),
  ar: () => import('./i18n/locales/ar'),
  zh: () => import('./i18n/locales/zh'),
  ja: () => import('./i18n/locales/ja'),
  ko: () => import('./i18n/locales/ko'),
  hi: () => import('./i18n/locales/hi'),
  bn: () => import('./i18n/locales/bn'),
  nl: () => import('./i18n/locales/nl'),
  sv: () => import('./i18n/locales/sv'),
  pl: () => import('./i18n/locales/pl'),
  ru: () => import('./i18n/locales/ru'),
  id: () => import('./i18n/locales/id'),
  vi: () => import('./i18n/locales/vi'),
};

/**
 * Loaded dictionaries. English is seeded at import time so the
 * fallback is always available synchronously; every other locale
 * lands here via loadLocale() (client switch / test setup) or
 * registerDictionary() (server-resolved first paint: the root
 * layout loads the active locale and passes it through
 * RegionProvider's initialDictionary prop, which seeds this
 * registry before any child renders — that is what keeps server
 * and client first renders identical).
 */
const loadedDictionaries = new Map<Language, Record<DictKey, string>>([
  ['en', englishDictionary],
]);

/** In-flight loads, so concurrent callers share one import. */
const loadPromises = new Map<Language, Promise<Record<DictKey, string>>>();

/** The dictionary for a language, or English when it is not loaded. */
export function getDictionary(language: Language): Record<DictKey, string> {
  return loadedDictionaries.get(language) ?? englishDictionary;
}

/** True once a locale's dictionary is in the registry. */
export function isLocaleLoaded(language: Language): boolean {
  return loadedDictionaries.has(language);
}

/**
 * Seed the registry with an already-loaded dictionary (idempotent).
 * Used for the server-resolved first paint and by tests that need a
 * partial dictionary (e.g. a missing-key fallback check). A partial
 * dictionary is allowed on purpose: tFor() falls back to English
 * for any key it does not define.
 */
export function registerDictionary(
  language: Language,
  dictionary: Record<DictKey, string>
): void {
  if (!dictionary || typeof dictionary !== 'object') return;
  loadedDictionaries.set(language, dictionary);
}

/**
 * Load a locale's dictionary (dynamic import, one chunk per locale).
 * Never throws and never rejects: an unknown language code, or a
 * chunk that fails to load, resolves to the English dictionary and
 * that fallback is cached, so a later call renders English instead
 * of retrying (and spinning) on every render.
 */
export async function loadLocale(
  language: Language
): Promise<Record<DictKey, string>> {
  const loaded = loadedDictionaries.get(language);
  if (loaded) return loaded;
  const pending = loadPromises.get(language);
  if (pending) return pending;
  const loader = (LOCALE_LOADERS as Record<string, () => Promise<LocaleModule>>)[language];
  if (!loader) return englishDictionary;
  const promise = loader()
    .then((mod) => {
      loadedDictionaries.set(language, mod.dictionary);
      return mod.dictionary;
    })
    .catch(() => {
      // Chunk failed to load: fail closed to English, never crash.
      loadedDictionaries.set(language, englishDictionary);
      return englishDictionary;
    })
    .finally(() => {
      loadPromises.delete(language);
    });
  loadPromises.set(language, promise);
  return promise;
}

/** Load every locale (test setup + the key-parity checks). */
export async function loadAllLocales(): Promise<Record<DictKey, string>[]> {
  return Promise.all(SUPPORTED_LANGUAGES.map((lang) => loadLocale(lang)));
}

/**
 * Test-only reset: drop every loaded locale except English and
 * forget in-flight loads. Vitest isolates modules per test file,
 * so this only ever affects the file that calls it.
 */
export function resetLoadedLocalesForTests(): void {
  loadedDictionaries.clear();
  loadedDictionaries.set('en', englishDictionary);
  loadPromises.clear();
}

/**
 * dirForLanguage (Section 14, I-3) — the single source of truth
 * for the HTML dir of a UI language: 'rtl' for Arabic, 'ltr' for
 * every other supported language. Backed by lib/region.ts
 * isRtlLanguage so the rtl set is defined in exactly one place.
 * The root layout derives the first-paint dir from the saved
 * sb-language cookie and the RegionProvider flips dir live on
 * language change; both should use this mapping.
 */
export function dirForLanguage(language: Language): 'rtl' | 'ltr' {
  return isRtlLanguage(language) ? 'rtl' : 'ltr';
}

export function tFor(language: Language, key: DictKey): string {
  return getDictionary(language)[key] ?? englishDictionary[key];
}

/** Fill {country} / {currency} placeholders in a banner string. */
export function bannerText(
  language: Language,
  countryName: string,
  currency: string
): string {
  // Overnight mission (B5, 2026-11-24): bannerDetected was
  // restored to the dictionary (pre-Section-16 strings, verbatim
  // from git history), so the banner sentence is translated again
  // instead of the Section 16 English-only template. tFor() falls
  // back to the English template for any language whose key is
  // missing, never undefined.
  return tFor(language, 'bannerDetected')
    .replace('{country}', countryName)
    .replace('{currency}', currency);
}
