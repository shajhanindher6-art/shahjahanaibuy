/**
 * Section 15, W7A — sitemap consolidation (B3, B6, A3, A4, C1, C9).
 *
 * Source-text assertions for the guard and the new entries, plus a
 * REAL generation test: with the placeholder Supabase env from
 * tests/setup.ts (no database, no network) the sitemap must still
 * resolve — every Supabase-backed section fails open to empty —
 * and the result must contain exactly the static + store + blog
 * URLs (+ the /find hub, no query pages — H-04 Strategy A), with
 * zero sample-laptop and zero invented URLs.
 *
 * The generation test is slow on purpose when the sandbox
 * black-holes the placeholder host: each DB section is bounded by
 * the 10s guard, so the worst case is ~10s (all four run
 * concurrently), never a hang. Timeout is 60s for that reason.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import sitemap from '@/app/sitemap';
import { getAllStorePages } from '@/lib/store-directory';
import { SEARCH_TERMS } from '@/lib/search-terms';
import { getAllPosts } from '@/lib/blog/posts';

function readSource(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

const SITE = 'https://shahjahanaibuy-b1zp.vercel.app';

describe('sitemap timeout guard (B3)', () => {
  const text = readSource('app/sitemap.ts');

  it('bounds every Supabase query with AbortSignal.timeout(10s)', () => {
    expect(text).toContain('SITEMAP_QUERY_TIMEOUT_MS = 10_000');
    expect(text).toContain('AbortSignal.timeout(SITEMAP_QUERY_TIMEOUT_MS)');
    // Both queries owned by this file abort directly (2×).
    expect(text.match(/\.abortSignal\(AbortSignal\.timeout/g)?.length).toBe(2);
  });

  it('runs the 4 DB sections concurrently via Promise.allSettled', () => {
    expect(text).toContain('Promise.allSettled');
    expect(text).toContain('withTimeout(');
    expect(text).toContain("withTimeout(\n      productSitemap(baseUrl),");
    expect(text).toContain("withTimeout(\n      taxonomySitemap(baseUrl),");
    expect(text).toContain("withTimeout(\n      liveSitemap(baseUrl),");
    expect(text).toContain("withTimeout(\n      creatorSitemap(baseUrl),");
    // Rejected sections degrade to empty, never throw.
    expect(text).toContain(
      "result.status === 'fulfilled' ? result.value : []"
    );
  });

  it('no longer awaits the DB sections sequentially', () => {
    expect(text).not.toContain('await productSitemap(baseUrl);');
    expect(text).not.toContain('await taxonomySitemap(baseUrl);');
    expect(text).not.toContain('await liveSitemap(baseUrl);');
    expect(text).not.toContain('await creatorSitemap(baseUrl);');
  });
});

describe('sitemap additions (B6, A3, A4, C1, C9)', () => {
  const text = readSource('app/sitemap.ts');

  it('adds the B6 feeds as static entries (embed removed in SEO Batch 3)', () => {
    for (const p of ['/rss.xml', '/deals/rss.xml']) {
      expect(text).toContain(`path: '${p}'`);
    }
    // SEO Batch 3 (F1): /widgets/embed was a B6 static entry, but it
    // carries robots noindex (chromeless iframe embed) and a sitemap
    // must not list a noindex URL — so the entry was removed.
    expect(text).not.toContain("path: '/widgets/embed'");
  });

  it('adds the A3/A4 index pages and the C1 tool as static entries', () => {
    for (const p of ['/stores', '/find', '/tools/coupons-cashback']) {
      expect(text).toContain(`path: '${p}'`);
    }
  });

  it('keeps /offline OUT of the sitemap (PWA shell, not content)', () => {
    expect(text).not.toContain("path: '/offline'");
    expect(text).not.toContain('`${baseUrl}/offline`');
    expect(text).toContain('/offline is DELIBERATELY absent');
  });

  it('derives store pages from the registry, never hardcoded', () => {
    expect(text).toContain('getAllStorePages');
    expect(text).toContain('function storeSitemap');
    expect(text).toContain('...storeSitemap(baseUrl),');
    // No hand-written store URL anywhere in the file.
    expect(text).not.toMatch(/\/stores\/[a-z]{2}\//);
  });

  // H-04 Strategy A (owner decision, 2026-12-01): the 500 /find/[query]
  // pages carry robots noindex, so a sitemap must not list them. The
  // findSitemap() generator was removed; the /find hub stays as a
  // static entry. This test replaces the old "derives find pages"
  // assertion — its intent (no hardcoded /find/ URLs) is kept below.
  it('lists NO /find/[query] pages (H-04 Strategy A)', () => {
    expect(text).not.toContain('function findSitemap');
    expect(text).not.toContain('findSitemap(baseUrl)');
    expect(text).not.toContain('`${baseUrl}/find/${term.slug}`');
    expect(text).not.toContain('SEARCH_TERMS');
    // No hardcoded /find/<slug> URL anywhere in the file; the hub
    // is the only /find entry and lives in the static list.
    expect(text).not.toMatch(/\/find\/[a-z0-9-]+\b/);
    expect(text).toContain("path: '/find'");
  });

  it('keeps the sample-laptop exclusion on both DB queries', () => {
    // Stage 2, S2-1: both queries exclude via the shared
    // EXCLUDED_SLUGS constant (lib/public-products.ts), not an
    // inline literal — same exclusion, one source of truth.
    expect(text).toContain('EXCLUDED_SLUGS');
    expect(text.match(/\.neq\('slug', EXCLUDED_SLUGS\[0\]\)/g)?.length).toBe(2);
    expect(text).not.toContain(".neq('slug', 'sample-laptop')");
  });

  it('stays a single-file sitemap (no multi-file split)', () => {
    expect(text).not.toContain('generateSitemaps');
    expect(text.match(/export default async function sitemap/g)?.length).toBe(1);
  });
});

describe('sitemap SEO Batch 1 (H-05, M-09)', () => {
  const text = readSource('app/sitemap.ts');

  // H-05: /sign-in and /sign-up carry noindex in their layouts, so
  // they must not be listed in the sitemap. /status and /coming-soon
  // were deliberately left in place (audit said "consider" only).
  it('keeps the noindex auth pages OUT of the sitemap (H-05)', () => {
    expect(text).not.toContain("path: '/sign-in'");
    expect(text).not.toContain("path: '/sign-up'");
    expect(text).not.toContain('`${baseUrl}/sign-in`');
    expect(text).not.toContain('`${baseUrl}/sign-up`');
    // Out of scope for this batch — still listed, by decision.
    expect(text).toContain("path: '/status'");
    expect(text).toContain("path: '/coming-soon'");
  });

  // M-09: the 10 tool pages that existed as routes but were missing
  // from the sitemap.
  const MISSING_TEN = [
    'compatibility-checker',
    'deal-stacker',
    'energy-cost',
    'negotiation-coach',
    'own-it-check',
    'persona-fit',
    'price-match',
    'refurbished-checklist',
    'repairability',
    'upgrade-advisor',
  ];

  it('lists all 10 previously missing tool pages (M-09)', () => {
    for (const tool of MISSING_TEN) {
      expect(text).toContain(`path: '/tools/${tool}'`);
    }
  });

  it('lists every app/tools/*/ route on disk — no tool route is left out', () => {
    const toolsDir = path.join(process.cwd(), 'app', 'tools');
    const routesOnDisk = fs
      .readdirSync(toolsDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          fs.existsSync(path.join(toolsDir, entry.name, 'page.tsx'))
      )
      .map((entry) => entry.name);
    // 46 tool routes on disk (audit M-09 count, re-verified here).
    expect(routesOnDisk.length).toBe(46);
    for (const tool of routesOnDisk) {
      expect(text).toContain(`path: '/tools/${tool}'`);
    }
  });
});

describe('sitemap registries behind the new entries', () => {
  it('store directory enumerates 85 pages with unique paths', () => {
    const pages = getAllStorePages();
    expect(pages.length).toBe(85);
    const paths = pages.map((p) => p.path);
    expect(new Set(paths).size).toBe(85);
    for (const p of ['/stores/pk/daraz', '/stores/us/ebay', '/stores/global/amazon']) {
      expect(paths).toContain(p);
    }
  });

  it('search terms are 500 curated queries with unique clean slugs', () => {
    expect(SEARCH_TERMS.length).toBe(500);
    const slugs = SEARCH_TERMS.map((t) => t.slug);
    expect(new Set(slugs).size).toBe(500);
    for (const slug of slugs) {
      expect(slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    }
    expect(slugs).toContain('macbook-air-13');
    expect(slugs).toContain('best-laptop-under-500');
  });

  it('blog posts are 21 (the sitemap blog section size)', () => {
    expect(getAllPosts().length).toBe(21);
  });
});

describe('sitemap generation fails open (B3, live behaviour)', () => {
  it(
    'resolves with static + store + blog URLs when the DB is unreachable (find query pages excluded, H-04)',
    async () => {
      const entries = await sitemap();
      const urls = entries.map((e) => e.url);

      // Spot-check every new section is present.
      for (const u of [
        `${SITE}/stores`,
        `${SITE}/stores/pk/daraz`,
        `${SITE}/stores/us/ebay`,
        `${SITE}/stores/global/amazon`,
        `${SITE}/find`,
        `${SITE}/tools/coupons-cashback`,
        // SEO Batch 1 (M-09): the 10 previously missing tool pages.
        `${SITE}/tools/compatibility-checker`,
        `${SITE}/tools/deal-stacker`,
        `${SITE}/tools/energy-cost`,
        `${SITE}/tools/negotiation-coach`,
        `${SITE}/tools/own-it-check`,
        `${SITE}/tools/persona-fit`,
        `${SITE}/tools/price-match`,
        `${SITE}/tools/refurbished-checklist`,
        `${SITE}/tools/repairability`,
        `${SITE}/tools/upgrade-advisor`,
        `${SITE}/rss.xml`,
        `${SITE}/deals/rss.xml`,
        // SEO Batch 3 (F1): /widgets/embed is no longer emitted —
        // it carries robots noindex, and a sitemap must not list
        // a noindex URL.
        `${SITE}/blog`,
      ]) {
        expect(urls).toContain(u);
      }

      // Full counts per section (DB sections are empty here — the
      // placeholder host is unreachable — so these are exact).
      const storeUrls = urls.filter((u) => u.startsWith(`${SITE}/stores/`));
      expect(storeUrls.length).toBe(85);
      // H-04 Strategy A: zero /find/[query] URLs in the sitemap.
      const findUrls = urls.filter((u) => u.startsWith(`${SITE}/find/`));
      expect(findUrls.length).toBe(0);
      expect(urls).not.toContain(`${SITE}/find/macbook-air-13`);
      expect(urls).not.toContain(`${SITE}/find/best-laptop-under-500`);
      const blogUrls = urls.filter((u) => u.startsWith(`${SITE}/blog/`));
      expect(blogUrls.length).toBe(21);

      // No DB-derived URL is invented when the DB is unreachable.
      expect(urls.filter((u) => /\/products\/.+/.test(u))).toEqual([]);
      expect(urls.filter((u) => /\/brands\/.+/.test(u))).toEqual([]);
      expect(urls.filter((u) => /\/categories\/.+/.test(u))).toEqual([]);
      expect(urls.filter((u) => /\/live\/.+/.test(u))).toEqual([]);
      expect(urls.filter((u) => /\/creators\/.+/.test(u))).toEqual([]);

      // Zero sample-laptop anywhere, zero duplicates, zero /offline.
      expect(urls.filter((u) => u.includes('sample-laptop'))).toEqual([]);
      expect(urls.filter((u) => u.includes('/offline'))).toEqual([]);
      // SEO Batch 1 (H-05): the noindex auth pages are not listed.
      expect(urls).not.toContain(`${SITE}/sign-in`);
      expect(urls).not.toContain(`${SITE}/sign-up`);
      expect(new Set(urls).size).toBe(urls.length);

      // Exact total: static entries (STATIC_PAGES + /blog) + blog
      // posts + store pages, all from the sources. H-04 Strategy A
      // removed the 500 /find/[query] entries but NOT the /find hub,
      // so the static count is unchanged at 99 and the total drops
      // by exactly 500 (was staticCount + 1 + 21 + 85 + 500).
      const staticCount =
        readSource('app/sitemap.ts').match(/^\s*\{ path: '/gm)?.length ?? 0;
      // Section 16 added 10 tool pages (4 P1 + 6 P2 tools), so the
      // static count moved 82 -> 92; SEO Batch 1 then removed the 2
      // noindex auth pages (H-05) and added the 10 missing tool
      // pages (M-09), so the count moved 92 -> 100; SEO Batch 3
      // removed the noindex /widgets/embed entry (F1: a sitemap
      // must not list a noindex URL), so the count moved 100 -> 99.
      // The value is asserted here so a future page addition fails
      // loudly instead of drifting.
      expect(staticCount).toBe(99);
      expect(urls.length).toBe(staticCount + 1 + 21 + 85 + 0);
    },
    60_000
  );
});
