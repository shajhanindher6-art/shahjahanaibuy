/**
 * SEO Batch 3 — REGRESSION AUDIT (read-only; local only).
 *
 * Verifies the Batch 1 + Batch 2 SEO fixes still hold against the
 * current local tree, and pins the sitemap / metadata / internal-link
 * invariants so a later edit cannot silently re-break them.
 *
 * Source-text + registry assertions only (same approach as the
 * Batch 2 SEO test files): no database, no network, no render.
 * DB-backed sitemap sections (products, taxonomy, live, creators)
 * cannot be enumerated from code alone — those are marked
 * CANNOT-VERIFY-from-code in the audit report, not asserted here.
 *
 * Two KNOWN pre-existing gaps were pinned as documented current
 * state (NOT Batch 1/2 regressions — both predate the batches)
 * and FIXED in SEO Batch 3 by the coordinator:
 *   KNOWN-GAP-1 (FIXED Batch 3): /widgets/embed was listed in the
 *     sitemap (app/sitemap.ts:231) AND carries robots noindex
 *     (app/widgets/embed/page.tsx). Sitemaps must not list noindex
 *     URLs. Fix: the /widgets/embed entry was removed from
 *     STATIC_PAGES (the noindex stays — it is an iframe embed).
 *   KNOWN-GAP-2 (FIXED Batch 3): /brands index
 *     (app/brands/page.tsx) had no page-level openGraph, so it
 *     inherited the root layout OG (homepage title + URL), which
 *     matched neither its own title ('Browse by brand') nor its
 *     canonical (/brands). Fix: an openGraph block mirroring
 *     app/categories/page.tsx was added (title 'Browse by brand —
 *     SmartBuy AI', url /brands), plus a matching twitter title.
 * Both tests below now assert the FIXED invariant.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SEARCH_TERMS } from '@/lib/search-terms';
import { getAllStorePages } from '@/lib/store-directory';
import { getAllPosts } from '@/lib/blog/posts';
import { SEASONAL_EVENTS } from '@/components/seasonal/events';

function readSource(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

function exists(rel: string): boolean {
  return fs.existsSync(path.join(process.cwd(), rel));
}

/** All app page.tsx route patterns, as segment arrays. */
function pageRoutePatterns(): string[][] {
  const out: string[][] = [];
  const walk = (dir: string, segs: string[]): void => {
    for (const entry of fs.readdirSync(path.join(process.cwd(), dir), {
      withFileTypes: true,
    })) {
      if (entry.isDirectory()) walk(`${dir}/${entry.name}`, [...segs, entry.name]);
      else if (entry.name === 'page.tsx') out.push(segs);
    }
  };
  walk('app', []);
  return out;
}

const PAGE_PATTERNS = pageRoutePatterns();

/** True when `path` (no query/hash) matches a real page route, incl. [slug] segments. */
function routeExists(urlPath: string): boolean {
  const clean = urlPath.split('?')[0].split('#')[0];
  if (clean === '' || clean === '/') return exists('app/page.tsx');
  const segs = clean.replace(/^\/+/, '').split('/').filter(Boolean);
  return PAGE_PATTERNS.some(
    (pat) =>
      pat.length === segs.length &&
      pat.every((p, i) => (p.startsWith('[') && p.endsWith(']')) || p === segs[i])
  );
}

function staticSitemapPaths(): string[] {
  const src = readSource('app/sitemap.ts');
  return [...src.matchAll(/\{\s*path:\s*'([^']*)'/g)].map((m) => m[1]);
}

/** Top-level metadata titles (same parser shape as the Batch 2 L-01 test). */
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
    if (regionDepth !== null && stack.length === 0 && /\btitle\s*:/.test(line)) {
      out.push(line.trim());
    }
    depth += opens - closes;
    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) stack.pop();
    if (
      regionDepth !== null &&
      depth <= regionDepth &&
      !/export const metadata\b/.test(line) &&
      !/function generateMetadata\b/.test(line)
    ) {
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

/** All href="..." / href='...' / href: '...' internal targets in a source file. */
function internalHrefs(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/href\s*=\s*["'{`](\/[^"'}` ]*)/g)) out.push(m[1]);
  for (const m of src.matchAll(/href:\s*'(\/[^']*)'/g)) out.push(m[1]);
  return out;
}

describe('SEO Batch 3 — check 1: sitemap route integrity', () => {
  it('every static sitemap path resolves to a real route or route handler', () => {
    const paths = staticSitemapPaths();
    // 100 after SEO Batch 1 (92 + 10 tools − 2 auth); SEO Batch 3
    // removed the noindex /widgets/embed entry (F1), so 99.
    expect(paths.length).toBe(99);
    const missing: string[] = [];
    for (const p of paths) {
      if (p === '') continue; // homepage, app/page.tsx
      if (p.endsWith('.xml')) {
        if (!exists(`app${p}/route.ts`)) missing.push(p);
        continue;
      }
      if (!routeExists(p)) missing.push(p);
    }
    expect(missing).toEqual([]);
  });

  it('the 5 sitemap event slugs exist in the seasonal-events registry', () => {
    const slugs = new Set(SEASONAL_EVENTS.map((e) => e.slug));
    for (const slug of ['cyber-monday', 'eid-al-adha', 'black-friday', '11-11', 'eid']) {
      expect(slugs.has(slug)).toBe(true);
    }
  });

  it('/find hub and /stores hub routes exist', () => {
    expect(routeExists('/find')).toBe(true);
    expect(routeExists('/stores')).toBe(true);
    expect(exists('app/find/[query]/page.tsx')).toBe(true);
    expect(exists('app/stores/[country]/[slug]/page.tsx')).toBe(true);
  });

  it('blog / live / creators dynamic routes exist for their sitemap sections', () => {
    expect(exists('app/blog/[slug]/page.tsx')).toBe(true);
    expect(exists('app/live/[slug]/page.tsx')).toBe(true);
    expect(exists('app/creators/[slug]/page.tsx')).toBe(true);
    expect(exists('app/products/[slug]/page.tsx')).toBe(true);
    expect(exists('app/brands/[slug]/page.tsx')).toBe(true);
    expect(exists('app/categories/[slug]/page.tsx')).toBe(true);
  });
});

describe('SEO Batch 3 — check 2: sitemap duplicates', () => {
  it('static list has no duplicate path', () => {
    const paths = staticSitemapPaths();
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('/blog is appended exactly once (not in the static list)', () => {
    const paths = staticSitemapPaths();
    expect(paths).not.toContain('/blog');
    const src = readSource('app/sitemap.ts');
    expect(src).toContain("url: `${baseUrl}/blog`");
  });

  it('generated sections are duplicate-free and do not collide with the static list', () => {
    const staticPaths = new Set(staticSitemapPaths());
    // H-04 Strategy A (owner decision, 2026-12-01): /find/[query]
    // URLs are no longer a generated sitemap section — the emission
    // check lives in tests/seo-h04-strategy-a.test.ts. The 500
    // curated terms still exist (the pages stay live for visitors),
    // so the uniqueness and non-collision guards stay here.
    const findUrls = SEARCH_TERMS.map((t) => `/find/${t.slug}`);
    expect(SEARCH_TERMS.length).toBe(500);
    expect(new Set(findUrls).size).toBe(500);
    const storeUrls = getAllStorePages().map((p) => p.path);
    expect(storeUrls.length).toBe(85);
    expect(new Set(storeUrls).size).toBe(85);
    const blogUrls = getAllPosts().map((p) => `/blog/${p.slug}`);
    expect(blogUrls.length).toBe(21);
    expect(new Set(blogUrls).size).toBe(21);
    for (const u of [...findUrls, ...storeUrls, ...blogUrls]) {
      expect(staticPaths.has(u)).toBe(false);
    }
    expect(new Set([...storeUrls, ...blogUrls]).size).toBe(
      storeUrls.length + blogUrls.length
    );
  });
});

describe('SEO Batch 3 — check 3: excluded auth URLs', () => {
  it('/sign-in and /sign-up are NOT sitemap entries', () => {
    const paths = staticSitemapPaths();
    expect(paths).not.toContain('/sign-in');
    expect(paths).not.toContain('/sign-up');
    const src = readSource('app/sitemap.ts');
    expect(src).not.toContain("path: '/sign-in'");
    expect(src).not.toContain("path: '/sign-up'");
  });

  it('/status and /coming-soon are still listed by design', () => {
    const paths = staticSitemapPaths();
    expect(paths).toContain('/status');
    expect(paths).toContain('/coming-soon');
  });
});

describe('SEO Batch 3 — check 4: tool-route inclusion (Batch 1 M-09)', () => {
  const TOOLS = [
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
  it.each(TOOLS)('tool %s is in the sitemap and exists as a route', (tool) => {
    expect(staticSitemapPaths()).toContain(`/tools/${tool}`);
    expect(exists(`app/tools/${tool}/page.tsx`)).toBe(true);
  });
});

describe('SEO Batch 3 — check 5: canonical URL consistency', () => {
  const CANONICALS: Array<[string, string]> = [
    ['app/products/page.tsx', '/products'],
    ['app/categories/page.tsx', '/categories'],
    ['app/brands/page.tsx', '/brands'],
    ['app/blog/layout.tsx', '/blog'],
    ['app/tools/layout.tsx', '/tools'],
    ['app/find/page.tsx', '/find'],
    ['app/stores/page.tsx', '/stores'],
    ['app/about/page.tsx', '/about'],
    ['app/search/layout.tsx', '/search'],
  ];
  it.each(CANONICALS)('%s canonical is appConfig.url + %s', (file, suffix) => {
    const src = readSource(file);
    expect(src).toContain(`canonical: \`\${appConfig.url}${suffix}\``);
  });

  it('no canonical is a hardcoded vercel.app URL', () => {
    for (const file of appPageAndLayoutFiles()) {
      const src = readSource(file);
      for (const line of src.split('\n')) {
        if (/canonical\s*:/.test(line)) {
          expect(line).not.toContain('shahjahanaibuy-b1zp.vercel.app');
        }
      }
    }
  });

  it('base URL is the single appConfig.url (no second base in sitemap)', () => {
    const src = readSource('app/sitemap.ts');
    expect(src).toContain('const baseUrl = appConfig.url;');
    expect(readSource('lib/config/app.ts')).toContain(
      "url: process.env.NEXT_PUBLIC_APP_URL || 'https://shahjahanaibuy-b1zp.vercel.app'"
    );
  });
});

describe('SEO Batch 3 — check 6: metadata title duplication', () => {
  it('root title template is unchanged (%s | SmartBuy AI)', () => {
    expect(readSource('app/layout.tsx')).toContain('template: `%s | ${appConfig.name}`');
  });

  it('no top-level metadata title ends with a brand suffix that would double', () => {
    const offenders: string[] = [];
    for (const file of appPageAndLayoutFiles()) {
      for (const t of metadataTitles(readSource(file))) {
        if (/[—|-]\s*SmartBuy AI['"`]?[,}\]]?\s*$/.test(t) || /\|\s*SmartBuy AI/.test(t)) {
          offenders.push(`${file} :: ${t}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the only top-level titles mentioning SmartBuy are the 3 documented skips + 2 product-name titles', () => {
    const found: string[] = [];
    for (const file of appPageAndLayoutFiles()) {
      for (const t of metadataTitles(readSource(file))) {
        if (t.includes('SmartBuy')) found.push(`${file} :: ${t}`);
      }
    }
    expect(found.sort()).toEqual([
      "app/auth/layout.tsx :: title: 'SmartBuy AI',",
      "app/extension/page.tsx :: title: 'SmartBuy Browser Extension',",
      "app/methodology/page.tsx :: title: 'How SmartBuy AI works',",
      "app/price-index/layout.tsx :: title: 'SmartBuy Price Index',",
      "app/widgets/embed/page.tsx :: title: 'SmartBuy AI price widget — embed',",
    ]);
  });
});

describe('SEO Batch 3 — check 7: Open Graph URL/title consistency', () => {
  const OG_PAGES: Array<[string, string, string]> = [
    ['app/about/page.tsx', 'About — SmartBuy AI', '/about'],
    ['app/find/page.tsx', 'Find it in 85 stores — SmartBuy AI', '/find'],
    ['app/stores/page.tsx', 'All stores — SmartBuy AI', '/stores'],
    ['app/blog/layout.tsx', 'Blog \\u2014 SmartBuy AI', '/blog'],
    ['app/products/page.tsx', 'All products — SmartBuy AI', '/products'],
    ['app/categories/page.tsx', 'Browse by category — SmartBuy AI', '/categories'],
    ['app/tools/layout.tsx', 'AI tools \\u2014 SmartBuy AI', '/tools'],
    ['app/events/page.tsx', 'Seasonal events — SmartBuy AI', '/events'],
    ['app/methodology/page.tsx', 'How SmartBuy AI works — SmartBuy AI', '/methodology'],
    ['app/search/layout.tsx', 'AI Product Search \\u2014 SmartBuy AI', '/search'],
  ];
  it.each(OG_PAGES)('%s og:title/og:url match its title and canonical', (file, ogTitle, urlPath) => {
    const src = readSource(file);
    expect(src).toContain(`title: '${ogTitle}'`);
    expect(src).toContain(`url: \`\${appConfig.url}${urlPath}\``);
    expect(src).toContain(`canonical: \`\${appConfig.url}${urlPath}\``);
  });

  it('taxonomy pages: og:title is the bare title + brand, og:url equals the canonical', () => {
    const src = readSource('lib/brand-category-seo.ts');
    expect(src).toContain("title: `${page.name} products — SmartBuy AI`,");
    expect(src).toContain('alternates: { canonical: url }');
    // openGraph block carries the same `url` variable as the canonical
    expect(src).toMatch(/openGraph:\s*\{\s*title: `\$\{page\.name\} products — SmartBuy AI`,\s*description,\s*url,/);
  });

  it('product pages: og:title is the product name + brand, og:url equals the canonical', () => {
    const src = readSource('lib/product-seo.ts');
    expect(src).toContain('const ogTitle = `${seo.name} — SmartBuy AI`;');
    expect(src).toMatch(/openGraph:\s*\{\s*title: ogTitle,\s*description,\s*url,/);
    expect(src).toContain('alternates: { canonical: url }');
  });

  it('FIXED in SEO Batch 3 (was KNOWN-GAP-2): /brands index has page-level OG matching its own title and canonical', () => {
    const src = readSource('app/brands/page.tsx');
    // Page-level OG mirroring app/categories/page.tsx — no longer
    // inherits the root layout OG (homepage title + URL).
    expect(src).toContain("title: 'Browse by brand — SmartBuy AI'");
    expect(src).toContain('url: `${appConfig.url}/brands`');
    expect(src).toContain("type: 'website'");
    expect(src).toContain("locale: 'en_US'");
    expect(src).toContain("title: 'Browse by brand — SmartBuy AI'");
    // The canonical is still the bare /brands URL.
    expect(src).toContain('canonical: `${appConfig.url}/brands`');
  });
});

describe('SEO Batch 3 — check 8: robots/noindex consistency', () => {
  it('auth + admin + dashboard + owner layouts are noindex and absent from the sitemap', () => {
    const paths = staticSitemapPaths();
    for (const file of [
      'app/sign-in/layout.tsx',
      'app/sign-up/layout.tsx',
      'app/auth/layout.tsx',
      'app/admin/layout.tsx',
      'app/dashboard/layout.tsx',
      'app/owner/layout.tsx',
      'app/forgot-password/layout.tsx',
      'app/verify-email/layout.tsx',
      'app/wishlists/layout.tsx',
    ]) {
      expect(readSource(file)).toContain('index: false');
    }
    for (const p of ['/sign-in', '/sign-up', '/admin', '/dashboard', '/owner', '/auth']) {
      expect(paths).not.toContain(p);
    }
  });

  it('robots.txt disallows the auth/admin/dashboard/api areas it must', () => {
    const src = readSource('app/robots.ts');
    for (const d of ['/api/', '/dashboard/', '/admin/', '/owner/', '/auth/']) {
      expect(src).toContain(d);
    }
    expect(src).toContain('/sitemap.xml');
  });

  it('M-05 utility pages are indexable and listed (Batch 2 NO-CHANGE holds)', () => {
    const paths = staticSitemapPaths();
    for (const p of [
      '/track', '/scan', '/p2p-match', '/coming-soon', '/status',
      '/live', '/referrals', '/partners', '/api-docs', '/docs',
    ]) {
      expect(paths).toContain(p);
      const page = readSource(`app${p}/page.tsx`);
      const layout = exists(`app${p}/layout.tsx`) ? readSource(`app${p}/layout.tsx`) : '';
      expect(page).not.toContain('index: false');
      expect(layout).not.toContain('index: false');
    }
  });

  it('FIXED in SEO Batch 3 (was KNOWN-GAP-1): /widgets/embed stays noindexed and is NOT sitemap-listed', () => {
    // The page is still noindex (chromeless iframe embed) …
    expect(readSource('app/widgets/embed/page.tsx')).toContain('index: false');
    // … but a sitemap must not list a noindex URL, so the entry
    // was removed from STATIC_PAGES in Batch 3.
    expect(staticSitemapPaths()).not.toContain('/widgets/embed');
  });
});

describe('SEO Batch 3 — check 9: internal links resolve to real routes', () => {
  it('footer hrefs all resolve (incl. /stores and /sitemap.xml)', () => {
    const src = readSource('components/layout/site-footer.tsx');
    const broken: string[] = [];
    for (const href of internalHrefs(src)) {
      const clean = href.split('?')[0].split('#')[0];
      if (clean === '/sitemap.xml' || clean === '/rss.xml') continue;
      if (!routeExists(clean)) broken.push(href);
    }
    expect(broken).toEqual([]);
    expect(src).toContain("{ href: '/stores', label: 'All stores' }");
    expect(src).toContain("{ href: '/sitemap.xml', label: 'Sitemap' }");
  });

  it('nav hrefs all resolve', () => {
    const src = readSource('components/layout/site-header.tsx');
    const broken = internalHrefs(src).filter((href) => {
      const clean = href.split('?')[0].split('#')[0];
      return clean !== '' && !routeExists(clean);
    });
    expect(broken).toEqual([]);
  });

  it('/find hub links to real /find/<slug> pages and /stores hub links to real store pages', () => {
    const findSrc = readSource('app/find/page.tsx');
    expect(findSrc).toContain('href={`/find/${term.slug}`}');
    const storesSrc = readSource('app/stores/page.tsx');
    expect(storesSrc).toContain('href={`/stores/${group.country}/${store.slug}`}');
    for (const p of getAllStorePages()) {
      expect(routeExists(p.path)).toBe(true);
    }
  });

  it('deal-card title links point at real /products/<slug> URLs', () => {
    const src = readSource('components/deals/deals-page-client.tsx');
    expect(src).toContain('href={`/products/${deal.product.slug}`}');
    expect(routeExists('/products/some-slug')).toBe(true);
  });
});

describe('SEO Batch 3 — check 10: no fabricated internal URLs', () => {
  it('/find/[query] links to no product pages (held for the H-04 owner decision)', () => {
    expect(readSource('app/find/[query]/page.tsx')).not.toContain('/products/');
  });

  it('no template href builds a /products/, /brands/, /categories/ or /events/ URL from a literal slug', () => {
    const offenders: string[] = [];
    const scan = (dir: string): void => {
      for (const entry of fs.readdirSync(path.join(process.cwd(), dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) scan(rel);
        else if (entry.name.endsWith('.tsx')) {
          const src = readSource(rel);
          for (const m of src.matchAll(/href=\{`(\/(?:products|brands|categories|events|live|creators|find|stores)\/[^`$]*)\}/g)) {
            offenders.push(`${rel} :: ${m[1]}`);
          }
        }
      }
    };
    scan('app');
    scan('components');
    expect(offenders).toEqual([]);
  });

  it('every constructed /products/<slug> href in app/components comes from a real slug variable', () => {
    const offenders: string[] = [];
    const scan = (dir: string): void => {
      for (const entry of fs.readdirSync(path.join(process.cwd(), dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) scan(rel);
        else if (entry.name.endsWith('.tsx')) {
          const src = readSource(rel);
          for (const m of src.matchAll(/href=\{`\/products\/\$\{([^}]+)\}`/g)) {
            if (!/(slug|Slug)/.test(m[1])) offenders.push(`${rel} :: ${m[0]}`);
          }
        }
      }
    };
    scan('app');
    scan('components');
    expect(offenders).toEqual([]);
  });
});

describe('SEO Batch 3 — check 11: affiliate rel attributes', () => {
  function countOccurrences(needle: string): number {
    let total = 0;
    const scan = (dir: string): void => {
      for (const entry of fs.readdirSync(path.join(process.cwd(), dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) scan(rel);
        else if (entry.name.endsWith('.tsx')) {
          total += readSource(rel).split(needle).length - 1;
        }
      }
    };
    scan('app');
    scan('components');
    return total;
  }

  it('the 32 Batch 1 anchors still carry rel="nofollow sponsored"', () => {
    expect(countOccurrences('nofollow sponsored')).toBe(32);
  });

  it('/find/[query] store anchor still carries rel="nofollow sponsored noopener noreferrer"', () => {
    expect(readSource('app/find/[query]/page.tsx')).toContain(
      'rel="nofollow sponsored noopener noreferrer"'
    );
  });

  it('parameterised tool links still carry rel="nofollow" (Batch 2 L-04)', () => {
    expect(readSource('components/tools/product-tools.tsx')).toContain(
      "rel={link.href.includes('?') ? 'nofollow' : undefined}"
    );
  });
});

describe('SEO Batch 3 — check 12: product/category/brand links', () => {
  it('brand/category badges link via slugify to real taxonomy routes', () => {
    const src = readSource('components/products/product-detail-client.tsx');
    expect(src).toContain('href={`/brands/${slugify(product.brand)}`}');
    expect(src).toContain('href={`/categories/${slugify(product.category)}`}');
    expect(readSource('lib/brand-category-seo.ts')).toContain('export function slugify');
    expect(routeExists('/brands/some-brand')).toBe(true);
    expect(routeExists('/categories/some-category')).toBe(true);
  });

  it('taxonomy sitemap entries are deduplicated by slug (deriveTaxonomySlugs)', () => {
    expect(readSource('lib/brand-category-seo.ts')).toContain('if (!seen.has(slug)) seen.set(slug, name);');
  });
});

describe('SEO Batch 3 — check 13: store hub discoverability', () => {
  it('/stores is linked from the footer and the hub links every store page', () => {
    expect(readSource('components/layout/site-footer.tsx')).toContain(
      "{ href: '/stores', label: 'All stores' }"
    );
    const hub = readSource('app/stores/page.tsx');
    expect(hub).toContain("from '@/lib/store-directory'");
    expect(hub).toContain('href={`/stores/${group.country}/${store.slug}`}');
    expect(getAllStorePages().length).toBe(85);
  });
});

describe('SEO Batch 3 — check 14: search query indexation metadata', () => {
  it('bare /search sitemap priority is 0.5 / weekly (Batch 2 M-04)', () => {
    const src = readSource('app/sitemap.ts');
    expect(src).toContain("{ path: '/search', priority: 0.5, changeFrequency: 'weekly' }");
  });

  it('/search?q= variants are noindexed by generateMetadata; bare /search is not', () => {
    const src = readSource('app/search/page.tsx');
    expect(src).toContain('export async function generateMetadata');
    expect(src).toContain('if (!firstParam(searchParams.q).trim())');
    expect(src).toContain('robots: { index: false, follow: true }');
    // The bare-page branch returns a canonical only — no robots block.
    const bareBranch = src.split('if (!firstParam(searchParams.q).trim())')[1].split('}')[0];
    expect(bareBranch).not.toContain('index: false');
    // The layout (bare landing page) stays indexable.
    expect(readSource('app/search/layout.tsx')).not.toContain('index: false');
  });
});
