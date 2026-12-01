/**
 * H-04 Strategy A (owner decision, 2026-12-01) — /find/ indexing.
 *
 * Decision: NOINDEX all 500 /find/[query] pages and remove them from
 * the sitemap; keep the /find hub indexable and sitemap-listed; keep
 * the query pages live for visitors; keep follow: true. H-03 product
 * links are SEPARATE scope and were NOT implemented here.
 *
 * Source-text assertions follow the repo's established metadata-test
 * pattern (cf. tests/section13-trust-metadata.test.ts); the sitemap
 * assertions run a REAL generation with the placeholder Supabase env
 * (cf. tests/sitemap-timeout.test.ts) — DB sections fail open to
 * empty, so the counts below are exact.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import sitemap from '@/app/sitemap';
import { SEARCH_TERMS } from '@/lib/search-terms';
import { getAllStorePages } from '@/lib/store-directory';
import { getAllPosts } from '@/lib/blog/posts';

function readSource(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

const SITE = 'https://shahjahanaibuy-b1zp.vercel.app';

// M-03: the five /find/ slugs that collide with /products/ slugs.
const COLLIDING_SLUGS = [
  'macbook-air-13',
  'dell-xps-13',
  'garmin-venu-3',
  'logitech-mx-master-3s',
  'sony-wh-1000xm5',
];

describe('H-04 Strategy A — /find/[query] metadata is noindex, follow', () => {
  const text = readSource('app/find/[query]/page.tsx');

  it('query-page generateMetadata carries robots noindex, follow', () => {
    expect(text).toContain('export async function generateMetadata');
    expect(text).toContain('robots: { index: false, follow: true }');
  });

  it('noindex applies to the query-page return, not the not-found branch', () => {
    // The unknown-slug branch returns only a title and the page 404s;
    // the robots field lives in the known-term return (with the
    // self-canonical), which is the actual query page.
    const canonicalIdx = text.indexOf(
      "canonical: `${appConfig.url}/find/${term.slug}`"
    );
    expect(canonicalIdx).toBeGreaterThan(0);
    const robotsIdx = text.indexOf('robots: { index: false, follow: true }');
    expect(robotsIdx).toBeGreaterThan(0);
    expect(robotsIdx).toBeLessThan(canonicalIdx);
  });

  it('query pages keep their self-canonical and store links (no content change)', () => {
    expect(text).toContain("canonical: `${appConfig.url}/find/${term.slug}`");
    expect(text).toContain('rel="nofollow sponsored noopener noreferrer"');
    // H-03 product links are separate scope — still none here.
    expect(text).not.toContain('/products/');
  });
});

describe('H-04 Strategy A — query pages remain accessible', () => {
  const text = readSource('app/find/[query]/page.tsx');

  it('generateStaticParams still enumerates all 500 terms', () => {
    expect(text).toContain('export function generateStaticParams');
    expect(text).toContain('SEARCH_TERMS');
  });

  it('unknown slugs still 404 (notFound path untouched)', () => {
    expect(text).toContain('notFound()');
  });

  it('the /find hub still links out to every query page', () => {
    expect(readSource('app/find/page.tsx')).toContain(
      'href={`/find/${term.slug}`}'
    );
  });
});

describe('H-04 Strategy A — sitemap source excludes query pages', () => {
  const text = readSource('app/sitemap.ts');

  it('the findSitemap generator is gone', () => {
    expect(text).not.toContain('function findSitemap');
    expect(text).not.toContain('findSitemap(baseUrl)');
    expect(text).not.toContain('`${baseUrl}/find/${term.slug}`');
    expect(text).not.toContain('SEARCH_TERMS');
  });

  it('the /find hub static entry is still present', () => {
    expect(text).toContain("path: '/find'");
  });
});

describe('H-04 Strategy A — /find hub stays indexable', () => {
  const hub = readSource('app/find/page.tsx');

  it('hub metadata has no robots noindex', () => {
    expect(hub).not.toContain('index: false');
    expect(hub).not.toContain('robots:');
  });

  it('hub keeps its self-canonical', () => {
    expect(hub).toContain('canonical: `${appConfig.url}/find`');
  });
});

describe('H-04 Strategy A — M-04 /search?q= unchanged', () => {
  it('/search?q= still noindexes with follow', () => {
    const text = readSource('app/search/page.tsx');
    expect(text).toContain('robots: { index: false, follow: true }');
  });

  it('bare /search stays sitemap-listed', () => {
    expect(readSource('app/sitemap.ts')).toContain("path: '/search'");
  });
});

describe('H-04 Strategy A — generated sitemap (real generation)', () => {
  it(
    'emits the hub, zero query URLs, and no unrelated URL is lost',
    async () => {
      const entries = await sitemap();
      const urls = entries.map((e) => e.url);

      // 1. Hub present, exactly once.
      expect(urls).toContain(`${SITE}/find`);
      expect(urls.filter((u) => u === `${SITE}/find`).length).toBe(1);

      // 2. All 500 query URLs excluded — count and full enumeration.
      const queryUrls = urls.filter((u) =>
        u.startsWith(`${SITE}/find/`)
      );
      expect(queryUrls).toEqual([]);
      expect(SEARCH_TERMS.length).toBe(500);
      for (const term of SEARCH_TERMS) {
        expect(urls).not.toContain(`${SITE}/find/${term.slug}`);
      }

      // 3. The five M-03 colliding slugs no longer compete as
      // sitemap entries (their /products/ counterparts are the
      // single canonical destination for those queries).
      for (const slug of COLLIDING_SLUGS) {
        expect(urls).not.toContain(`${SITE}/find/${slug}`);
      }

      // 4. No unrelated sitemap URL was accidentally removed —
      // spot-check every section that must survive.
      for (const u of [
        `${SITE}/stores`,
        `${SITE}/stores/pk/daraz`,
        `${SITE}/stores/us/ebay`,
        `${SITE}/stores/global/amazon`,
        `${SITE}/search`,
        `${SITE}/tools/coupons-cashback`,
        `${SITE}/tools/compatibility-checker`,
        `${SITE}/tools/upgrade-advisor`,
        `${SITE}/rss.xml`,
        `${SITE}/deals/rss.xml`,
        `${SITE}/blog`,
        `${SITE}/blog/${getAllPosts()[0].slug}`,
      ]) {
        expect(urls).toContain(u);
      }

      // 5. Exact counts: static 99 (hub is 1 of them) + /blog +
      // blog posts + store pages + ZERO find query pages.
      const storeUrls = urls.filter((u) =>
        u.startsWith(`${SITE}/stores/`)
      );
      expect(storeUrls.length).toBe(getAllStorePages().length);
      expect(storeUrls.length).toBe(85);
      const blogUrls = urls.filter((u) =>
        u.startsWith(`${SITE}/blog/`)
      );
      expect(blogUrls.length).toBe(getAllPosts().length);
      expect(blogUrls.length).toBe(21);
      const staticCount =
        readSource('app/sitemap.ts').match(/^\s*\{ path: '/gm)?.length ??
        0;
      expect(staticCount).toBe(99);
      expect(urls.length).toBe(staticCount + 1 + 21 + 85 + 0);

      // 6. Guards carried over: no duplicates, no /offline, no
      // noindex auth pages.
      expect(new Set(urls).size).toBe(urls.length);
      expect(urls.filter((u) => u.includes('/offline'))).toEqual([]);
      expect(urls).not.toContain(`${SITE}/sign-in`);
      expect(urls).not.toContain(`${SITE}/sign-up`);
    },
    60_000
  );
});
