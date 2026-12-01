/**
 * SEO Batch 2 (L-01 remainder) — duplicate metadata title suffixes.
 *
 * Batch 1 stripped the redundant " — SmartBuy AI" suffix from the
 * in-scope pages and left ~88 static metadata title fields doubled
 * site-wide (admin pages, ~40 tools sub-pages, misc pages). This
 * batch strips the suffix at the per-page level in those files; the
 * root layout title template (`%s | SmartBuy AI` in app/layout.tsx)
 * is deliberately untouched, so each bare title below renders once
 * with the brand, e.g. "Budget Finder | SmartBuy AI".
 *
 * What is pinned here:
 * 1. The root template still exists (a page that relied on it must
 *    keep rendering with exactly one brand suffix).
 * 2. Every fixed title is present in its bare form.
 * 3. No top-level metadata title anywhere in app/** still carries a
 *    "SmartBuy AI" suffix — except the three documented skips, where
 *    stripping is not safe (see SKIPPED below).
 * 4. The openGraph/twitter titles of the fixed pages still carry the
 *    brand — they render standalone, are NOT templated, and must NOT
 *    have been stripped along with the metadata title.
 *
 * Source-text assertions (same approach as the Section 13/16/17
 * metadata tests) — the pages import the site header/footer, so they
 * are not imported here. No database, no network.
 *
 * NOTE on escapes: several source titles spell the em dash / apostrophe
 * as literal `\\u2014` / `\\u2019` escape sequences. The expected strings
 * below double those backslashes so the TS string value is the same
 * literal text as the source file.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

function readSource(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

/**
 * Top-level (templated) metadata titles in one source file: every
 * `title:` line inside an `export const metadata` object or a
 * `generateMetadata` function body, excluding lines inside an
 * openGraph/twitter block. Guide-link lists (app/help, app/support)
 * and toast titles (app/sign-up) are NOT metadata and are outside
 * those regions, so they are never collected here.
 */
function metadataTitles(src: string): string[] {
  const lines = src.split('\n');
  const stack: { key: string; depth: number }[] = [];
  let depth = 0;
  let regionDepth: number | null = null;
  const out: string[] = [];
  for (const line of lines) {
    const opens = (line.match(/\{/g) ?? []).length;
    const closes = (line.match(/\}/g) ?? []).length;
    if (regionDepth === null) {
      if (/export const metadata\b/.test(line) || /function generateMetadata\b/.test(line)) {
        regionDepth = depth;
      }
    }
    const keyMatch = /\b(openGraph|twitter)\s*:\s*\{/.exec(line);
    if (keyMatch) stack.push({ key: keyMatch[1], depth: depth + opens - 1 });
    if (
      regionDepth !== null &&
      stack.length === 0 &&
      /\btitle\s*:/.test(line)
    ) {
      out.push(line.trim());
    }
    depth += opens - closes;
    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) stack.pop();
    if (regionDepth !== null && depth <= regionDepth && !/export const metadata\b/.test(line) && !/function generateMetadata\b/.test(line)) {
      regionDepth = null;
    }
  }
  return out;
}

function appPageAndLayoutFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(path.join(process.cwd(), dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name === 'page.tsx' || entry.name === 'layout.tsx') out.push(rel);
    }
  };
  walk('app');
  return out.sort();
}

// [file, bare metadata title] — the 92 static titles this batch stripped.
const FIXED_TITLES: Array<[string, string]> = [
  ['app/admin/ai/page.tsx', 'AI control center — Admin'],
  ['app/admin/data-quality/page.tsx', 'Data quality — Admin'],
  ['app/admin/ingestion-failures/page.tsx', 'Ingestion failures — Admin'],
  ['app/admin/monitoring/page.tsx', 'Monitoring — Admin'],
  ['app/admin/products/[id]/page.tsx', 'Edit product — Admin'],
  ['app/admin/products/[id]/specs/page.tsx', 'Verify specs — Admin'],
  ['app/admin/products/page.tsx', 'Products — Admin'],
  ['app/admin/products/review/page.tsx', 'Catalog review — Admin'],
  ['app/admin/refresh-runs/page.tsx', 'Price refresh runs — Admin'],
  ['app/admin/users/page.tsx', 'Users — Admin'],
  ['app/api-docs/page.tsx', 'API Docs'],
  ['app/blog/[slug]/page.tsx', 'Blog'],
  ['app/bookmarklet/layout.tsx', 'Track from any store'],
  ['app/brands/page.tsx', 'Browse by brand'],
  ['app/bundles/layout.tsx', 'Budget-to-Cart Allocator'],
  ['app/changelog/page.tsx', 'Changelog'],
  ['app/cookies/page.tsx', 'Cookie Policy'],
  ['app/creators/[slug]/page.tsx', 'Creator not found'],
  ['app/creators/page.tsx', 'Creators'],
  ['app/dashboard/saved-searches/page.tsx', 'Saved searches'],
  ['app/docs/page.tsx', 'Documentation'],
  ['app/editorial-policy/page.tsx', 'Editorial Policy'],
  ['app/extension/page.tsx', 'SmartBuy Browser Extension'],
  ['app/forgot-password/layout.tsx', 'Forgot password'],
  ['app/help/page.tsx', 'Help Center'],
  ['app/live/[slug]/page.tsx', 'Live shopping'],
  ['app/live/page.tsx', 'Live shopping'],
  ['app/market-reports/layout.tsx', 'Market reports'],
  ['app/mobile-app/page.tsx', 'Mobile app'],
  ['app/offline/layout.tsx', 'You\\u2019re Offline'],
  ['app/p2p-match/page.tsx', 'Traveler luggage matcher'],
  ['app/partners/page.tsx', 'Partners'],
  ['app/platforms/page.tsx', 'Platforms'],
  ['app/press/page.tsx', 'Press'],
  ['app/price-index/layout.tsx', 'SmartBuy Price Index'],
  ['app/pricing/page.tsx', 'Pricing'],
  ['app/referrals/page.tsx', 'Referrals'],
  ['app/scan/layout.tsx', 'Scan a Product'],
  ['app/sign-in/layout.tsx', 'Sign in'],
  ['app/status/page.tsx', 'Status'],
  ['app/support/page.tsx', 'Support'],
  ['app/sustainability/page.tsx', 'Sustainability'],
  ['app/tools/api-quota-calculator/page.tsx', 'API Quota & Tier Calculator'],
  ['app/tools/best-time-calendar/layout.tsx', 'Best time to buy'],
  ['app/tools/budget-finder/page.tsx', 'Budget Finder'],
  ['app/tools/catalog-freshness/page.tsx', 'Catalog Freshness Dashboard'],
  ['app/tools/cheapest-store-by-category/page.tsx', 'Cheapest Store by Category'],
  ['app/tools/compatibility-checker/page.tsx', 'AI Accessory Compatibility Checker'],
  ['app/tools/coupons-cashback/page.tsx', 'Coupons & Cashback Finder'],
  ['app/tools/currency-converter/page.tsx', 'Currency Converter'],
  ['app/tools/deal-checker/page.tsx', 'Deal Checker'],
  ['app/tools/deal-score-breakdown/page.tsx', 'Deal Score Breakdown Explorer'],
  ['app/tools/deal-stacker/page.tsx', 'AI Deal Stacker'],
  ['app/tools/eco-coach/layout.tsx', 'AI Eco Shopping Coach'],
  ['app/tools/emi-calculator/page.tsx', 'EMI Calculator'],
  ['app/tools/emi-vs-saving/page.tsx', 'EMI vs Save-Then-Buy Comparator'],
  ['app/tools/energy-cost/page.tsx', 'AI Energy Cost Calculator'],
  ['app/tools/expense-tracker/layout.tsx', 'Expense tracker'],
  ['app/tools/forecast-explainer/page.tsx', 'Forecast Explainer'],
  ['app/tools/future-you-planner/layout.tsx', 'Future You planner'],
  ['app/tools/gift-occasions/page.tsx', 'Gift Occasion Planner'],
  ['app/tools/gift-splitter/page.tsx', 'Gift Budget Splitter'],
  ['app/tools/help-me-choose/layout.tsx', 'Help me choose'],
  ['app/tools/landed-cost/page.tsx', 'Landed Cost Calculator'],
  ['app/tools/list-optimizer/layout.tsx', 'Shopping list optimizer'],
  ['app/tools/monthly-planner/layout.tsx', 'Monthly shopping planner'],
  ['app/tools/negotiation-coach/page.tsx', 'Negotiation Coach'],
  ['app/tools/own-it-check/page.tsx', 'Already-Own-It Guard'],
  ['app/tools/persona-fit/page.tsx', 'AI Persona Fit Finder'],
  ['app/tools/price-alert-simulator/page.tsx', 'Price Alert Simulator'],
  ['app/tools/price-drop-digest/layout.tsx', 'Price-drop digest'],
  ['app/tools/price-history/page.tsx', 'Price History Explorer'],
  ['app/tools/price-match/page.tsx', 'AI Price-Match Finder'],
  ['app/tools/price-protection/page.tsx', 'Price Protection Check'],
  ['app/tools/product-qa/layout.tsx', 'AI Product Q&A'],
  ['app/tools/real-price-converter/page.tsx', 'Inflation-Adjusted (Real-Price) Converter'],
  ['app/tools/refurbished-checklist/page.tsx', 'AI Refurbished Buying Checklist'],
  ['app/tools/repairability/page.tsx', 'AI Repairability Explorer'],
  ['app/tools/savings-dashboard/layout.tsx', 'Savings dashboard'],
  ['app/tools/smart-home-agent/layout.tsx', 'AI Smart Home Reorder Agent'],
  ['app/tools/store-finder/layout.tsx', 'Store Finder'],
  ['app/tools/store-trust-checker/page.tsx', 'Store Trust Checker'],
  ['app/tools/subscription-manager/layout.tsx', 'Subscription manager'],
  ['app/tools/target-price-picker/page.tsx', 'Smart Target-Price Picker'],
  ['app/tools/trade-in-finder/layout.tsx', 'Trade-in & second-hand finder'],
  ['app/tools/upgrade-advisor/page.tsx', 'AI Upgrade Advisor'],
  ['app/tools/volatility-ranking/page.tsx', 'Price Volatility Ranking'],
  ['app/tools/warranty-claim-helper/layout.tsx', 'AI Warranty Claim Helper'],
  ['app/verify-email/layout.tsx', 'Verify email'],
  ['app/warranty-plans/layout.tsx', 'Warranty & insurance plans'],
  ['app/widgets/page.tsx', 'Embeddable Price Widgets'],
  ['app/wishlists/layout.tsx', 'Shared wishlist'],
];

// [file, old suffixed title] — the 63 fixed pages whose openGraph AND
// twitter titles still carry the brand (standalone, not templated).
const OG_KEPT: Array<[string, string]> = [
  ['app/bookmarklet/layout.tsx', 'Track from any store \\u2014 SmartBuy AI'],
  ['app/bundles/layout.tsx', 'Budget-to-Cart Allocator \\u2014 SmartBuy AI'],
  ['app/creators/page.tsx', 'Creators — SmartBuy AI'],
  ['app/extension/page.tsx', 'SmartBuy Browser Extension — SmartBuy AI'],
  ['app/live/page.tsx', 'Live shopping — SmartBuy AI'],
  ['app/market-reports/layout.tsx', 'Market reports \\u2014 SmartBuy AI'],
  ['app/mobile-app/page.tsx', 'Mobile app — SmartBuy AI'],
  ['app/offline/layout.tsx', 'You\\u2019re Offline \\u2014 SmartBuy AI'],
  ['app/p2p-match/page.tsx', 'Traveler luggage matcher — SmartBuy AI'],
  ['app/partners/page.tsx', 'Partners — SmartBuy AI'],
  ['app/price-index/layout.tsx', 'SmartBuy Price Index \\u2014 SmartBuy AI'],
  ['app/referrals/page.tsx', 'Referrals — SmartBuy AI'],
  ['app/scan/layout.tsx', 'Scan a Product \\u2014 SmartBuy AI'],
  ['app/sign-in/layout.tsx', 'Sign in — SmartBuy AI'],
  ['app/sustainability/page.tsx', 'Sustainability — SmartBuy AI'],
  ['app/tools/api-quota-calculator/page.tsx', 'API Quota & Tier Calculator — SmartBuy AI'],
  ['app/tools/best-time-calendar/layout.tsx', 'Best time to buy — SmartBuy AI'],
  ['app/tools/budget-finder/page.tsx', 'Budget Finder — SmartBuy AI'],
  ['app/tools/catalog-freshness/page.tsx', 'Catalog Freshness Dashboard — SmartBuy AI'],
  ['app/tools/cheapest-store-by-category/page.tsx', 'Cheapest Store by Category — SmartBuy AI'],
  ['app/tools/compatibility-checker/page.tsx', 'AI Accessory Compatibility Checker — SmartBuy AI'],
  ['app/tools/coupons-cashback/page.tsx', 'Coupons & Cashback Finder — SmartBuy AI'],
  ['app/tools/currency-converter/page.tsx', 'Currency Converter — SmartBuy AI'],
  ['app/tools/deal-checker/page.tsx', 'Deal Checker — SmartBuy AI'],
  ['app/tools/deal-score-breakdown/page.tsx', 'Deal Score Breakdown Explorer — SmartBuy AI'],
  ['app/tools/deal-stacker/page.tsx', 'AI Deal Stacker — SmartBuy AI'],
  ['app/tools/eco-coach/layout.tsx', 'AI Eco Shopping Coach — SmartBuy AI'],
  ['app/tools/emi-calculator/page.tsx', 'EMI Calculator — SmartBuy AI'],
  ['app/tools/emi-vs-saving/page.tsx', 'EMI vs Save-Then-Buy Comparator — SmartBuy AI'],
  ['app/tools/energy-cost/page.tsx', 'AI Energy Cost Calculator — SmartBuy AI'],
  ['app/tools/expense-tracker/layout.tsx', 'Expense tracker — SmartBuy AI'],
  ['app/tools/forecast-explainer/page.tsx', 'Forecast Explainer — SmartBuy AI'],
  ['app/tools/future-you-planner/layout.tsx', 'Future You planner — SmartBuy AI'],
  ['app/tools/gift-occasions/page.tsx', 'Gift Occasion Planner — SmartBuy AI'],
  ['app/tools/gift-splitter/page.tsx', 'Gift Budget Splitter — SmartBuy AI'],
  ['app/tools/help-me-choose/layout.tsx', 'Help me choose — SmartBuy AI'],
  ['app/tools/landed-cost/page.tsx', 'Landed Cost Calculator — SmartBuy AI'],
  ['app/tools/list-optimizer/layout.tsx', 'Shopping list optimizer — SmartBuy AI'],
  ['app/tools/monthly-planner/layout.tsx', 'Monthly shopping planner — SmartBuy AI'],
  ['app/tools/negotiation-coach/page.tsx', 'Negotiation Coach — SmartBuy AI'],
  ['app/tools/own-it-check/page.tsx', 'Already-Own-It Guard — SmartBuy AI'],
  ['app/tools/persona-fit/page.tsx', 'AI Persona Fit Finder — SmartBuy AI'],
  ['app/tools/price-alert-simulator/page.tsx', 'Price Alert Simulator — SmartBuy AI'],
  ['app/tools/price-drop-digest/layout.tsx', 'Price-drop digest — SmartBuy AI'],
  ['app/tools/price-history/page.tsx', 'Price History Explorer — SmartBuy AI'],
  ['app/tools/price-match/page.tsx', 'AI Price-Match Finder — SmartBuy AI'],
  ['app/tools/price-protection/page.tsx', 'Price Protection Check — SmartBuy AI'],
  ['app/tools/product-qa/layout.tsx', 'AI Product Q&A — SmartBuy AI'],
  ['app/tools/real-price-converter/page.tsx', 'Inflation-Adjusted (Real-Price) Converter — SmartBuy AI'],
  ['app/tools/refurbished-checklist/page.tsx', 'AI Refurbished Buying Checklist — SmartBuy AI'],
  ['app/tools/repairability/page.tsx', 'AI Repairability Explorer — SmartBuy AI'],
  ['app/tools/savings-dashboard/layout.tsx', 'Savings dashboard — SmartBuy AI'],
  ['app/tools/smart-home-agent/layout.tsx', 'AI Smart Home Reorder Agent — SmartBuy AI'],
  ['app/tools/store-finder/layout.tsx', 'Store Finder — SmartBuy AI'],
  ['app/tools/store-trust-checker/page.tsx', 'Store Trust Checker — SmartBuy AI'],
  ['app/tools/subscription-manager/layout.tsx', 'Subscription manager — SmartBuy AI'],
  ['app/tools/target-price-picker/page.tsx', 'Smart Target-Price Picker — SmartBuy AI'],
  ['app/tools/trade-in-finder/layout.tsx', 'Trade-in & second-hand finder — SmartBuy AI'],
  ['app/tools/upgrade-advisor/page.tsx', 'AI Upgrade Advisor — SmartBuy AI'],
  ['app/tools/volatility-ranking/page.tsx', 'Price Volatility Ranking — SmartBuy AI'],
  ['app/tools/warranty-claim-helper/layout.tsx', 'AI Warranty Claim Helper — SmartBuy AI'],
  ['app/warranty-plans/layout.tsx', 'Warranty & insurance plans \\u2014 SmartBuy AI'],
  ['app/widgets/page.tsx', 'Embeddable Price Widgets — SmartBuy AI'],
];

// Titles this batch deliberately did NOT strip (L-01 remainder skips):
// - app/methodology/page.tsx: 'How SmartBuy AI works' — the brand is the
//   subject of the title, not a suffix; there is nothing to strip, and
//   renaming it would change its meaning.
// - app/auth/layout.tsx: 'SmartBuy AI' — the /auth/* callback layout has
//   no non-brand page name; stripping would leave an empty title, and no
//   file in the repo uses the `absolute:` title form.
// - app/widgets/embed/page.tsx: 'SmartBuy AI price widget — embed' — the
//   brand is a prefix (the product name), not a trailing suffix, and the
//   route is a noindex iframe embed, so there is no SEO effect.
const SKIPPED_TITLES: Array<[string, string]> = [
  ['app/methodology/page.tsx', 'How SmartBuy AI works'],
  ['app/auth/layout.tsx', 'SmartBuy AI'],
  ['app/widgets/embed/page.tsx', 'SmartBuy AI price widget — embed'],
];

describe('SEO Batch 2 L-01 — duplicate title suffixes', () => {
  it('keeps the root title template (%s | SmartBuy AI) in app/layout.tsx', () => {
    const root = readSource('app/layout.tsx');
    expect(root).toContain('template: `%s | ${appConfig.name}`');
  });

  it.each(FIXED_TITLES)('%s: metadata title is the bare %s', (file, bare) => {
    expect(readSource(file)).toContain(`title: '${bare}'`);
  });

  it.each(OG_KEPT)(
    '%s: openGraph/twitter titles still carry the brand (standalone, not templated)',
    (file, suffixed) => {
      const src = readSource(file);
      // Exactly two copies remain: openGraph.title + twitter.title.
      // (The top-level metadata title was stripped to the bare form.)
      expect(src.split(`'${suffixed}'`).length - 1).toBe(2);
    },
  );

  it('blog post pages: generateMetadata uses the bare post title', () => {
    const src = readSource('app/blog/[slug]/page.tsx');
    expect(src).toContain("if (!post) return { title: 'Blog' };");
    expect(src).toContain('title: post.title,');
    expect(src).not.toContain('SmartBuy AI Blog');
  });

  it('creators/live dynamic pages: metadata title bare, OG/twitter keep the brand', () => {
    const creators = readSource('app/creators/[slug]/page.tsx');
    expect(creators).toContain("return { title: 'Creator not found' };");
    expect(creators).toContain("title: creator.displayName ?? 'Creator',");
    expect(creators).toContain(
      "const title = `${creator.displayName ?? 'Creator'} — SmartBuy AI`;",
    );
    const live = readSource('app/live/[slug]/page.tsx');
    expect(live).toContain("return { title: 'Live shopping' };");
    expect(live).toContain('title: session.title,');
    expect(live).toContain('const title = `${session.title} — SmartBuy AI`;');
  });

  it('no top-level metadata title still carries a SmartBuy AI suffix (except the 3 skips)', () => {
    const allowed = new Set(SKIPPED_TITLES.map(([f, t]) => `${f}::${t}`));
    const doubled: string[] = [];
    for (const file of appPageAndLayoutFiles()) {
      for (const line of metadataTitles(readSource(file))) {
        if (!line.includes('SmartBuy AI')) continue;
        const m = /title:\s*'(.*)'/.exec(line);
        const value = m ? m[1] : line;
        if (!allowed.has(`${file}::${value}`)) doubled.push(`${file}: ${line}`);
      }
    }
    expect(doubled).toEqual([]);
  });

  it('the three skipped titles are exactly the documented ones', () => {
    for (const [file, title] of SKIPPED_TITLES) {
      expect(readSource(file)).toContain(`title: '${title}'`);
    }
  });
});
