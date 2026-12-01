/**
 * Tests for the 20-language i18n expansion (S5#12, lib/i18n.ts +
 * lib/region.ts).
 *
 * Key parity (168 DictKeys × 20 languages), detection (country →
 * language, browser tag → language), the auto-translated label set,
 * and the RTL flag. Translations themselves are machine
 * translations — these tests check coverage and plumbing, not
 * linguistic quality.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  bannerText,
  dirForLanguage,
  getDictionary,
  isLocaleLoaded,
  loadAllLocales,
  registerDictionary,
  tFor,
  type DictKey,
} from '@/lib/i18n';
import {
  AUTO_TRANSLATED_LANGUAGES,
  COUNTRY_LANGUAGE,
  LANGUAGES,
  REGIONS,
  SUPPORTED_LANGUAGES,
  isAutoTranslatedLanguage,
  isRtlLanguage,
  isSupportedLanguage,
  languageForCountry,
  languageFromBrowserLanguage,
  languageMeta,
} from '@/lib/region';

const EXPECTED_KEYS: DictKey[] = [
  'navHome',
  'navFeatures',
  'navHowItWorks',
  'navPricing',
  'navSignIn',
  'navGetStarted',
  'navDashboard',
  'navTools',
  'navSearch',
  'navDeals',
  'navCompare',
  'navBrands',
  'heroBadge',
  'heroTitleA',
  'heroTitleB',
  'heroTitleC',
  'heroSubtitle',
  'heroCtaStart',
  'heroCtaSearch',
  'heroNoCard',
  'heroFreeForever',
  'searchPlaceholder',
  'buy',
  'whereToBuy',
  'inStock',
  'outOfStock',
  'noListings',
  'bannerDetected',
  'bannerChange',
  'bannerDismiss',
  'footerProduct',
  'footerCompany',
  'footerResources',
  'footerTransparency',
  'footerLegal',
  'footerTagline',
  'newsletterHeading',
  'homeFeaturedHeading',
  'homeFeaturesHeading',
  'homeToolsHeading',
  'homeToolsMoreHeading',
  'homeHowItWorksHeading',
  'homeTestimonialsHeading',
  'homeCtaHeading',
  'homeCtaSubheading',
  // Section 14, I-2: 35 footer link labels.
  'footerLinkAiTools',
  'footerLinkPlatforms',
  'footerLinkCategories',
  'footerLinkScanProduct',
  'footerLinkEvents',
  'footerLinkBundles',
  'footerLinkGiftFinder',
  'footerLinkTrackPrice',
  'footerLinkAbout',
  'footerLinkContact',
  'footerLinkPress',
  'footerLinkChangelog',
  'footerLinkPrivacyPolicy',
  'footerLinkBlog',
  'footerLinkDocumentation',
  'footerLinkSupport',
  'footerLinkHelpCenter',
  'footerLinkCreatorStorefronts',
  'footerLinkMobileApp',
  'footerLinkPartners',
  'footerLinkReferrals',
  'footerLinkP2pMatch',
  'footerLinkWidgets',
  'footerLinkBrowserExtension',
  'footerLinkBookmarklet',
  'footerLinkComingSoon',
  'footerLinkMethodology',
  'footerLinkAffiliateDisclosure',
  'footerLinkPriceIndex',
  'footerLinkMarketReports',
  'footerLinkSustainability',
  'footerLinkStatus',
  'footerLinkApiDocs',
  'footerLinkLiveShopping',
  'footerLinkWarrantyPlans',
  'footerLinkTermsOfService',
  'footerLinkCookiePolicy',
  // Section 14, I-4: 12 tools-hub chrome strings.
  'toolsHubTitle',
  'toolsHubIntro',
  'toolsHubGroupEveryday',
  'toolsHubGroupMoney',
  'toolsHubGroupTrust',
  'toolsHubGroupFuture',
  'toolsHubNew',
  'toolsHubOpenTool',
  'toolsHubBlockedNote',
  'toolsHubComingNext',
  'toolsHubComingNextText',
  'toolsHubSeeRoadmap',
  // Section 14, I-5: 12 page headings. (Pricing reuses
  // navPricing, Platforms reuses footerLinkPlatforms, Help Center
  // reuses footerLinkHelpCenter — no duplicate keys for those.)
  'pageHeadingSearch',
  'pageHeadingDeals',
  'pageHeadingCompare',
  'pageHeadingBrands',
  'pageHeadingCategories',
  'pageHeadingEvents',
  'pageHeadingBundles',
  'pageHeadingGifts',
  'pageHeadingBlog',
  'pageHeadingFaq',
  'pageHeadingAbout',
  'pageHeadingContact',
  // Section 15, C3: 25 tool headings, 6 shared labels,
  // 24 dashboard strings, 8 product-detail headings.
  'toolHeadingBestTime',
  'toolHeadingBudgetFinder',
  'toolHeadingCurrencyConverter',
  'toolHeadingCouponsCashback',
  'toolHeadingDealChecker',
  'toolHeadingEcoCoach',
  'toolHeadingEmiCalculator',
  'toolHeadingExpenseTracker',
  'toolHeadingForecastExplainer',
  'toolHeadingFutureYou',
  'toolHeadingGiftSplitter',
  'toolHeadingHelpMeChoose',
  'toolHeadingLandedCost',
  'toolHeadingListOptimizer',
  'toolHeadingMonthlyPlanner',
  'toolHeadingPriceAlertSimulator',
  'toolHeadingPriceDropDigest',
  'toolHeadingPriceHistory',
  'toolHeadingPriceProtection',
  'toolHeadingProductQa',
  'toolHeadingSavingsDashboard',
  'toolHeadingSmartHomeAgent',
  'toolHeadingStoreFinder',
  'toolHeadingSubscriptionManager',
  'toolHeadingTradeInFinder',
  'toolHeadingWarrantyHelper',
  'commonCancel',
  'commonSave',
  'commonSeeAll',
  'commonTryAgain',
  'commonRemove',
  'commonPriceNotListed',
  'dashAlertHealth',
  'dashBuyListEmpty',
  'dashNoSavings',
  'dashNoPriceDrops',
  'dashNoUpcomingDeals',
  'dashNoDropsSimulated',
  'dashListsAtAGlance',
  'dashNoProtectionWatches',
  'dashAiAssistant',
  'dashDownloadData',
  'dashDeleteAccount',
  'dashYourDigest',
  'dashWeeklyDigest',
  'dashAddFromStore',
  'dashNoTrackedProducts',
  'dashPushSelfTest',
  'dashRecentActivity',
  'dashReferralLink',
  'dashSavingsHistory',
  'dashTechBudget',
  'dashYourWatchedPrices',
  'dashWebhookAlerts',
  'productAiSummary',
  'productPros',
  'productCons',
  'productAlternatives',
  'productPriceHistory',
  'productPriceDropPrediction',
  'productReviews',
  'productSpecifications',
];

const NEW_12 = ['ar', 'zh', 'ja', 'ko', 'hi', 'bn', 'nl', 'sv', 'pl', 'ru', 'id', 'vi'] as const;

// Phase 5.5 Task C: dictionaries are lazy now — load all 20 once
// for the whole file (same keys, same values, loaded on demand).
beforeAll(async () => { await loadAllLocales(); });

describe('20-language registry', () => {
  it('supports exactly 20 languages', () => {
    expect(SUPPORTED_LANGUAGES).toHaveLength(20);
    expect(LANGUAGES).toHaveLength(20);
    expect(new Set(SUPPORTED_LANGUAGES).size).toBe(20);
  });

  it('has one dictionary per language with all 168 keys, no more and no fewer', () => {
    for (const lang of SUPPORTED_LANGUAGES) {
      expect(isLocaleLoaded(lang)).toBe(true);
      const keys = Object.keys(getDictionary(lang)).sort();
      expect(keys).toEqual([...EXPECTED_KEYS].sort());
      for (const key of EXPECTED_KEYS) {
        expect(typeof getDictionary(lang)[key]).toBe('string');
        expect(getDictionary(lang)[key].length).toBeGreaterThan(0);
      }
    }
  });

  it('keeps the original 8 languages (no regression)', () => {
    for (const lang of ['en', 'ur', 'de', 'fr', 'es', 'it', 'pt', 'tr'] as const) {
      // Phase 4 (test quality): a truthy check passes when the
      // translator echoes the untranslated key back. A real
      // translation never equals the raw key.
      expect(tFor(lang, 'navHome')).not.toBe('navHome');
      expect(tFor(lang, 'buy')).not.toBe('buy');
    }
    expect(tFor('de', 'buy')).toBe('Kaufen');
    expect(tFor('ur', 'buy')).toBe('Kharidein');
  });

  it('gives every new language a real translation, not the English string', () => {
    // navHome is skipped: Dutch genuinely uses "Home" too.
    for (const lang of NEW_12) {
      expect(tFor(lang, 'navFeatures')).not.toBe(tFor('en', 'navFeatures'));
      expect(tFor(lang, 'buy')).not.toBe(tFor('en', 'buy'));
    }
  });

  it('gives the Section 14 keys real translations, not English, in the machine-translated languages', () => {
    for (const lang of NEW_12) {
      expect(tFor(lang, 'footerLinkAbout')).not.toBe(tFor('en', 'footerLinkAbout'));
      expect(tFor(lang, 'toolsHubTitle')).not.toBe(tFor('en', 'toolsHubTitle'));
      expect(tFor(lang, 'pageHeadingSearch')).not.toBe(tFor('en', 'pageHeadingSearch'));
    }
  });

  it('renders the Section 14 English strings', () => {
    expect(tFor('en', 'footerLinkScanProduct')).toBe('Scan a Product');
    expect(tFor('en', 'footerLinkPrivacyPolicy')).toBe('Privacy Policy');
    expect(tFor('en', 'toolsHubTitle')).toBe('AI tools');
    expect(tFor('en', 'toolsHubGroupEveryday')).toBe('Everyday tools — AI that helps daily');
    expect(tFor('en', 'toolsHubOpenTool')).toBe('Open tool');
    expect(tFor('en', 'pageHeadingSearch')).toBe('AI Product Search');
    expect(tFor('en', 'pageHeadingDeals')).toBe('Smart Deal Finder');
    expect(tFor('en', 'pageHeadingAbout')).toBe('About SmartBuy AI');
  });
});

describe('auto-translated labelling', () => {
  it('marks exactly the 12 new languages as auto-translated', () => {
    expect([...AUTO_TRANSLATED_LANGUAGES].sort()).toEqual([...NEW_12].sort());
    for (const lang of NEW_12) {
      expect(isAutoTranslatedLanguage(lang)).toBe(true);
      expect(languageMeta(lang).autoTranslated).toBe(true);
    }
    for (const lang of ['en', 'ur', 'de', 'fr', 'es', 'it', 'pt', 'tr'] as const) {
      expect(isAutoTranslatedLanguage(lang)).toBe(false);
      expect(languageMeta(lang).autoTranslated).toBeFalsy();
    }
  });

  it('falls back to English metadata for an unknown code', () => {
    expect(languageMeta('xx' as never).code).toBe('en');
  });
});

describe('detection', () => {
  it('maps the new languages from their countries', () => {
    expect(languageForCountry('JP')).toBe('ja');
    expect(languageForCountry('KR')).toBe('ko');
    expect(languageForCountry('TW')).toBe('zh');
    expect(languageForCountry('ID')).toBe('id');
    expect(languageForCountry('VN')).toBe('vi');
    expect(languageForCountry('BD')).toBe('bn');
    expect(languageForCountry('NL')).toBe('nl');
    expect(languageForCountry('PL')).toBe('pl');
    expect(languageForCountry('AE')).toBe('ar');
    expect(languageForCountry('SA')).toBe('ar');
    expect(languageForCountry('EG')).toBe('ar');
    expect(languageForCountry('QA')).toBe('ar');
    expect(languageForCountry('MA')).toBe('ar');
  });

  it('keeps India on English (Hindi is browser-language only)', () => {
    expect(languageForCountry('IN')).toBe('en');
    expect(languageFromBrowserLanguage('hi-IN')).toBe('hi');
  });

  it('maps the new languages from browser tags', () => {
    expect(languageFromBrowserLanguage('ar-EG')).toBe('ar');
    expect(languageFromBrowserLanguage('zh-CN')).toBe('zh');
    expect(languageFromBrowserLanguage('ja-JP')).toBe('ja');
    expect(languageFromBrowserLanguage('ru-RU')).toBe('ru');
    expect(languageFromBrowserLanguage('sv-SE')).toBe('sv');
    expect(languageFromBrowserLanguage('bn-BD')).toBe('bn');
    expect(languageFromBrowserLanguage('vi-VN')).toBe('vi');
    expect(languageFromBrowserLanguage('id-ID')).toBe('id');
    expect(languageFromBrowserLanguage('ko-KR')).toBe('ko');
    expect(languageFromBrowserLanguage('nl-NL')).toBe('nl');
    expect(languageFromBrowserLanguage('pl-PL')).toBe('pl');
  });

  it('still falls back to English for unknown countries and tags', () => {
    expect(languageForCountry('IS')).toBe('en');
    expect(languageForCountry(null)).toBe('en');
    expect(languageFromBrowserLanguage('cs-CZ')).toBeNull();
    expect(languageFromBrowserLanguage(null)).toBeNull();
  });

  it('keeps every region code covered by COUNTRY_LANGUAGE and consistent with its suggested language', () => {
    for (const region of REGIONS) {
      expect(COUNTRY_LANGUAGE[region.code]).toBeDefined();
      expect(region.suggestedLanguage).toBe(COUNTRY_LANGUAGE[region.code]);
      expect(isSupportedLanguage(region.suggestedLanguage)).toBe(true);
    }
  });
});

describe('RTL', () => {
  it('flags Arabic as RTL and nothing else', () => {
    expect(isRtlLanguage('ar')).toBe(true);
    expect(languageMeta('ar').rtl).toBe(true);
    for (const lang of SUPPORTED_LANGUAGES) {
      if (lang !== 'ar') {
        expect(isRtlLanguage(lang)).toBe(false);
        expect(languageMeta(lang).rtl).toBeFalsy();
      }
    }
    // Roman Urdu is Latin-script and stays LTR.
    expect(isRtlLanguage('ur')).toBe(false);
    expect(isRtlLanguage(null)).toBe(false);
    expect(isRtlLanguage(undefined)).toBe(false);
  });

  it('dirForLanguage is the single source of truth for html dir (Section 14, I-3)', () => {
    expect(dirForLanguage('ar')).toBe('rtl');
    for (const lang of SUPPORTED_LANGUAGES) {
      if (lang !== 'ar') expect(dirForLanguage(lang)).toBe('ltr');
    }
  });
});

describe('heroSubtitle — single source of truth (Section 14, I-1)', () => {
  it('is the honest subtitle in every language', () => {
    // The honest subtitle claims only what the site does; it does
    // not promise real-time prices or price-drop alerts.
    expect(tFor('en', 'heroSubtitle')).toContain('searches our catalog');
    expect(tFor('en', 'heroSubtitle')).not.toMatch(/real-?time/i);
    expect(tFor('en', 'heroSubtitle')).not.toContain('price-drop alerts');
    for (const lang of SUPPORTED_LANGUAGES) {
      expect(getDictionary(lang).heroSubtitle.length).toBeGreaterThan(0);
    }
  });

  it('hero-copy.tsx renders the dictionary string, with no local copy', () => {
    const src = readFileSync(join(process.cwd(), 'components/home/hero-copy.tsx'), 'utf8');
    expect(src).toContain("tFor(language, 'heroSubtitle')");
    expect(src).not.toContain('const HONEST_SUBTITLE');
    expect(src).not.toContain('HONEST_SUBTITLE[');
  });
});

describe('tFor fallback', () => {
  it('returns the English string for a missing key instead of crashing', async () => {
    // A partial dictionary (one key missing) must fall back to
    // English for that key, never undefined — register the partial
    // copy, assert, then restore the pristine dictionary.
    const { dictionary: jaDictionary } = await import('@/lib/i18n/locales/ja');
    const partial = { ...jaDictionary } as Record<string, string | undefined>;
    delete partial.buy;
    registerDictionary('ja', partial as Record<DictKey, string>);
    try {
      expect(tFor('ja', 'buy')).toBe(getDictionary('en').buy);
    } finally {
      registerDictionary('ja', jaDictionary);
    }
  });
});

describe('Section 15, C3 — tool / dashboard / product-detail keys', () => {
  it('renders the Section 15 English strings', () => {
    expect(tFor('en', 'toolHeadingBestTime')).toBe('Best time to buy');
    expect(tFor('en', 'toolHeadingPriceHistory')).toBe('Price History Explorer');
    expect(tFor('en', 'toolHeadingProductQa')).toBe('AI Product Q&A');
    expect(tFor('en', 'commonSave')).toBe('Save');
    expect(tFor('en', 'commonCancel')).toBe('Cancel');
    expect(tFor('en', 'commonSeeAll')).toBe('See all');
    expect(tFor('en', 'commonTryAgain')).toBe('Try again');
    expect(tFor('en', 'commonRemove')).toBe('Remove');
    expect(tFor('en', 'commonPriceNotListed')).toBe('Price not listed');
    expect(tFor('en', 'dashAlertHealth')).toBe('Alert health');
    expect(tFor('en', 'dashBuyListEmpty')).toBe('Your buy list is empty');
    expect(tFor('en', 'dashNoSavings')).toBe('No savings recorded yet');
    expect(tFor('en', 'productAiSummary')).toBe('AI Summary');
    expect(tFor('en', 'productPros')).toBe('Pros');
    expect(tFor('en', 'productReviews')).toBe('Reviews');
    expect(tFor('en', 'productSpecifications')).toBe('Specifications');
  });

  it('gives the Section 15 keys real translations, not English, in the machine-translated languages', () => {
    for (const lang of NEW_12) {
      expect(tFor(lang, 'commonSave')).not.toBe(tFor('en', 'commonSave'));
      expect(tFor(lang, 'commonCancel')).not.toBe(tFor('en', 'commonCancel'));
      expect(tFor(lang, 'dashNoSavings')).not.toBe(tFor('en', 'dashNoSavings'));
      expect(tFor(lang, 'productAiSummary')).not.toBe(tFor('en', 'productAiSummary'));
      expect(tFor(lang, 'toolHeadingBestTime')).not.toBe(tFor('en', 'toolHeadingBestTime'));
    }
  });
});

describe('bannerDetected — region banner translation (Overnight B5)', () => {
  it('restores the pre-Section-16 English template with placeholders', () => {
    expect(tFor('en', 'bannerDetected')).toBe(
      "You're browsing from {country} — prices shown in {currency} (≈)",
    );
  });

  it('renders the banner sentence in the UI language, not English', () => {
    // Exact German rendering, placeholders filled.
    expect(bannerText('de', 'Deutschland', 'EUR')).toBe(
      'Du surfst aus Deutschland — Preise werden in EUR angezeigt (≈)',
    );
    // Every other language fills both placeholders and differs
    // from the English rendering — the Section 16 regression was
    // an English-only banner for all 19 other languages.
    const english = bannerText('en', 'Testland', 'XXX');
    for (const lang of SUPPORTED_LANGUAGES) {
      if (lang === 'en') continue;
      const rendered = bannerText(lang, 'Testland', 'XXX');
      expect(rendered).toContain('Testland');
      expect(rendered).toContain('XXX');
      expect(rendered).not.toContain('{country}');
      expect(rendered).not.toContain('{currency}');
      expect(rendered).not.toBe(english);
    }
  });
});
