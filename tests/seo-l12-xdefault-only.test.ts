/**
 * L-12 Option B (owner decision 2026-12-01) — hreflang x-default only.
 *
 * The old maps declared 21 hreflang alternates (x-default + 20 UI
 * languages) all pointing at the same URL — 21 "versions" of one
 * page — and on inheriting routes (e.g. /status) they pointed at
 * the home URL instead of the page itself (live-verified in the
 * L-12 analysis). There are no localized routes and no translated
 * page versions, so there is nothing real to declare per language.
 * Only x-default remains, pointing at the page's own canonical
 * URL. Per-language hreflang needs localized routes with
 * genuinely translated content first (wave 2 trigger).
 *
 * Source-text assertions follow the repo's established pattern
 * (cf. tests/seo-batch2-findings.test.ts); the sitemap checks run
 * a REAL generation with the placeholder Supabase env (cf.
 * tests/seo-m11-deals-sitemap.test.ts).
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import sitemap from '@/app/sitemap';

function readSource(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

const SITE = 'https://shahjahanaibuy-b1zp.vercel.app';

// Every UI language code. None of these may appear as a key in a
// hreflang languages map while no localized routes exist.
const LANGUAGE_CODES =
  /'(en|ur|de|fr|es|it|pt|tr|ar|zh|ja|ko|hi|bn|nl|sv|pl|ru|id|vi)':/;

function mapBlock(text: string, startMarker: string): string {
  const start = text.indexOf(startMarker);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = text.indexOf('};', start);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end + 2);
}

describe('L-12 Option B — no language-code hreflang mappings (source)', () => {
  it('root layout: x-default only, pointing at the homepage', () => {
    const text = readSource('app/layout.tsx');
    const block = mapBlock(text, 'const languageAlternates');
    expect(block).toContain("'x-default': appConfig.url");
    expect(block).not.toMatch(LANGUAGE_CODES);
    expect(text).not.toContain('for (const lang of SUPPORTED_LANGUAGES)');
    expect(text).toContain('L-12 Option B');
  });

  it('product page: x-default only, pointing at the product URL', () => {
    const text = readSource('app/products/[slug]/page.tsx');
    const block = mapBlock(text, 'const languages');
    expect(block).toContain("'x-default': url");
    expect(block).not.toMatch(LANGUAGE_CODES);
    expect(text).not.toContain('for (const lang of SUPPORTED_LANGUAGES)');
    expect(text).toContain('L-12 Option B');
    // Canonical unchanged.
    expect(text).toContain('alternates: { canonical: url, languages }');
    expect(text).toContain('const url = `${appConfig.url}/products/${seo.slug}`;');
  });

  it('RSS alternate remains unaffected', () => {
    const text = readSource('app/layout.tsx');
    expect(text).toContain("'application/rss+xml': '/rss.xml'");
  });

  it('other page canonicals unchanged', () => {
    expect(readSource('app/about/page.tsx')).toContain(
      'canonical: `${appConfig.url}/about`'
    );
    expect(readSource('app/deals/layout.tsx')).toContain(
      'canonical: `${appConfig.url}/deals`'
    );
    expect(readSource('app/blog/[slug]/page.tsx')).toContain(
      'alternates: { canonical: url }'
    );
  });

  it('H-04 remains intact (source)', () => {
    expect(readSource('app/find/[query]/page.tsx')).toContain(
      'robots: { index: false, follow: true }'
    );
    expect(readSource('app/sitemap.ts')).not.toContain('findSitemap');
  });

  it('M-11 remains intact (source)', () => {
    const sitemapText = readSource('app/sitemap.ts');
    expect(sitemapText).toContain(
      "{ path: '/deals', priority: 0.5, changeFrequency: 'weekly' }"
    );
    expect(sitemapText).toContain(
      "{ path: '/deals/rss.xml', priority: 0.5, changeFrequency: 'daily' }"
    );
  });
});

describe('L-12 Option B — H-04 + M-11 hold in the generated sitemap', () => {
  it(
    'generated sitemap is unchanged by the hreflang edit',
    async () => {
      const entries = await sitemap();
      const urls = entries.map((e) => e.url);
      const byUrl = new Map(entries.map((e) => [e.url, e]));

      // M-11 holds.
      const deals = byUrl.get(`${SITE}/deals`);
      expect(deals?.priority).toBe(0.5);
      expect(deals?.changeFrequency).toBe('weekly');
      const rss = byUrl.get(`${SITE}/deals/rss.xml`);
      expect(rss?.priority).toBe(0.5);
      expect(rss?.changeFrequency).toBe('daily');

      // H-04 holds: zero /find/[query] URLs, hub present once.
      expect(urls.filter((u) => u.startsWith(`${SITE}/find/`))).toEqual(
        []
      );
      expect(urls.filter((u) => u === `${SITE}/find`).length).toBe(1);

      // Total unchanged: 99 static + 1 blog + 21 posts + 85 stores
      // + 0 find query pages = 206; no duplicates.
      expect(urls.length).toBe(99 + 1 + 21 + 85 + 0);
      expect(new Set(urls).size).toBe(urls.length);
    },
    60_000
  );
});
