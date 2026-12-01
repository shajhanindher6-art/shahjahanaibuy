/**
 * M-11 Option A (owner decision, 2026-12-01) — /deals sitemap hint.
 *
 * Decision: lower /deals from priority 0.9/daily to 0.5/weekly while
 * no live deals exist (ranked-deals API returns total 0 since the
 * demo deals expired 30 Nov 2026). Restore to 0.9/daily when the
 * ranked-deals API returns total > 0 and active deals are
 * owner-verified. /deals/rss.xml stays 0.5/daily. The /deals page,
 * layout, metadata, robots, canonical, UI and structured data are
 * all untouched — this file covers the sitemap entry only.
 *
 * Source-text assertions follow the repo's established pattern (cf.
 * tests/section13-trust-metadata.test.ts); the value assertions run
 * a REAL generation with the placeholder Supabase env (cf.
 * tests/sitemap-timeout.test.ts) — DB sections fail open to empty,
 * so the counts below are exact.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import sitemap from '@/app/sitemap';

function readSource(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

const SITE = 'https://shahjahanaibuy-b1zp.vercel.app';

describe('M-11 Option A — /deals sitemap entry (source)', () => {
  const text = readSource('app/sitemap.ts');

  it('/deals priority is 0.5 (was 0.9)', () => {
    expect(text).toContain(
      "{ path: '/deals', priority: 0.5, changeFrequency: 'weekly' }"
    );
    expect(text).not.toContain(
      "{ path: '/deals', priority: 0.9, changeFrequency: 'daily' }"
    );
  });

  it('the M-11 comment states the lowered hint and the restore trigger', () => {
    expect(text).toContain('M-11: sitemap hint lowered while no live deals exist');
    expect(text).toContain('Restore to');
    expect(text).toContain('0.9/daily when the ranked-deals API returns total > 0');
  });

  it('/deals/rss.xml is untouched at 0.5/daily', () => {
    expect(text).toContain(
      "{ path: '/deals/rss.xml', priority: 0.5, changeFrequency: 'daily' }"
    );
  });

  it('the /deals page, metadata and robots are untouched', () => {
    // No robots field on the deals layout (page stays indexable);
    // canonical and title unchanged.
    const layout = readSource('app/deals/layout.tsx');
    expect(layout).not.toContain('robots:');
    expect(layout).toContain("canonical: `${appConfig.url}/deals`");
    expect(layout).toContain("title: 'Smart Deal Finder'");
  });
});

describe('M-11 Option A — generated sitemap (real generation)', () => {
  it(
    'emits /deals at 0.5/weekly, RSS at 0.5/daily, and nothing else changed',
    async () => {
      const entries = await sitemap();
      const urls = entries.map((e) => e.url);
      const byUrl = new Map(entries.map((e) => [e.url, e]));

      // 1–3. /deals present with the lowered values.
      const deals = byUrl.get(`${SITE}/deals`);
      expect(deals).toBeDefined();
      expect(deals?.priority).toBe(0.5);
      expect(deals?.changeFrequency).toBe('weekly');

      // 4. RSS feed unchanged.
      const rss = byUrl.get(`${SITE}/deals/rss.xml`);
      expect(rss).toBeDefined();
      expect(rss?.priority).toBe(0.5);
      expect(rss?.changeFrequency).toBe('daily');

      // 5–6. /deals present exactly once; static count still 99.
      expect(urls.filter((u) => u === `${SITE}/deals`).length).toBe(1);
      const staticCount =
        readSource('app/sitemap.ts').match(/^\s*\{ path: '/gm)?.length ??
        0;
      expect(staticCount).toBe(99);

      // 7–8. H-04 holds: zero /find/[query] URLs, hub present once.
      expect(urls.filter((u) => u.startsWith(`${SITE}/find/`))).toEqual(
        []
      );
      expect(urls.filter((u) => u === `${SITE}/find`).length).toBe(1);

      // 9. No unrelated sitemap URL changed — spot-check every
      // section's entry with its expected values.
      const EXPECTED: Array<[string, number, string]> = [
        [`${SITE}/search`, 0.5, 'weekly'],
        [`${SITE}/compare`, 0.8, 'weekly'],
        [`${SITE}/find`, 0.7, 'weekly'],
        [`${SITE}/stores`, 0.7, 'weekly'],
        [`${SITE}/tools/coupons-cashback`, 0.6, 'weekly'],
        [`${SITE}/rss.xml`, 0.5, 'weekly'],
        [`${SITE}/products`, 0.7, 'weekly'],
        [`${SITE}/brands`, 0.7, 'weekly'],
        [`${SITE}/categories`, 0.7, 'weekly'],
      ];
      for (const [url, priority, changeFrequency] of EXPECTED) {
        const entry = byUrl.get(url);
        expect(entry).toBeDefined();
        expect(entry?.priority).toBe(priority);
        expect(entry?.changeFrequency).toBe(changeFrequency);
      }

      // Total unchanged apart from the M-11 value change (a value
      // change moves no URL): 99 static + 1 blog + 21 posts +
      // 85 stores + 0 find query pages = 206.
      expect(urls.length).toBe(99 + 1 + 21 + 85 + 0);
      expect(new Set(urls).size).toBe(urls.length);
    },
    60_000
  );
});
