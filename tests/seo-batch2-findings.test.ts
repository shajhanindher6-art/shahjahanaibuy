/**
 * SEO Implementation Batch 2 — regression tests for the Agent C
 * findings (M-01, M-02, M-04, M-06, M-10, L-03, L-04, L-11,
 * L-14, L-15), plus pins for the findings deliberately left
 * unchanged (M-03, L-12 owner decisions; L-10 framework
 * limitation; L-13 no-handle rule).
 *
 * Rule throughout: only recorded facts are ever rendered — a
 * price is quoted only when its validity date is set, a retailer
 * count only when listings exist, a rating only with real reviews,
 * product names only from the catalog. Nothing here invents data.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildProductDescription,
  buildProductMetadata,
  type ProductSeoData,
} from '@/lib/product-seo';
import {
  buildTaxonomyMetadata,
  buildTaxonomySitemapEntries,
  type TaxonomyPageData,
} from '@/lib/brand-category-seo';
import { SEARCH_TERMS } from '@/lib/search-terms';
import {
  getProductSlugsForStaticParams,
  getTaxonomySlugsForStaticParams,
} from '@/lib/static-params';
import { ProductTools } from '@/components/tools/product-tools';

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    rel,
    ...props
  }: {
    href: string;
    children: React.ReactNode;
    rel?: string;
    [key: string]: unknown;
  }) =>
    React.createElement(
      'a',
      { href, ...(rel ? { rel } : {}), ...props },
      children
    ),
}));

function readSource(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

const SITE = 'https://shahjahanaibuy-b1zp.vercel.app';

const macbook: ProductSeoData = {
  id: '3aa8470f-7bcd-448d-bd09-bd1ce13c31f6',
  name: 'MacBook Air 13',
  slug: 'macbook-air-13',
  description: 'Apple MacBook Air 13 with M-series chip.',
  brand: 'Apple',
  category: 'Laptops',
  imageUrl: 'https://example.com/macbook.jpg',
  gtin: null,
  confidenceScore: 95,
  lowestPrice: 999,
  // H-06 Task 2 — recorded currency: buildProductDescription
  // quotes "From $999." only when the price's currency is
  // recorded (not assumed) and a validity date is set.
  priceCurrency: 'USD',
  priceCurrencyAssumed: false,
  priceValidUntil: null,
  inStock: true,
  averageRating: 0,
  reviewCount: 0,
  dataFreshness: '2026-11-12T08:00:00.000Z',
};

describe('M-01 — richer product descriptions from recorded facts only', () => {
  it('appends a fresh price, the retailer count and real reviews to a thin recorded description', () => {
    expect(
      buildProductDescription({
        ...macbook,
        priceValidUntil: '2026-12-31',
        retailerCount: 3,
        averageRating: 4.5,
        reviewCount: 12,
      })
    ).toBe(
      'Apple MacBook Air 13 with M-series chip. From $999. Compare prices across 3 retailers. Rated 4.5 out of 5 from 12 reviews.'
    );
  });

  it('uses singular forms for one retailer / one review', () => {
    expect(
      buildProductDescription({
        ...macbook,
        priceValidUntil: '2026-12-31',
        retailerCount: 1,
        averageRating: 5,
        reviewCount: 1,
      })
    ).toBe(
      'Apple MacBook Air 13 with M-series chip. From $999. Compare prices across 1 retailer. Rated 5 out of 5 from 1 review.'
    );
  });

  it('never quotes a price whose validity date is null (stale or unknown age)', () => {
    // Fixture models the live state: price recorded, but stale —
    // priceValidUntil null, no reviews, no retailer count.
    expect(buildProductDescription(macbook)).toBe(
      'Apple MacBook Air 13 with M-series chip.'
    );
    expect(
      buildProductDescription({ ...macbook, retailerCount: 0 })
    ).toBe('Apple MacBook Air 13 with M-series chip.');
  });

  it('bakes the retailer count into the fallback when no description is recorded', () => {
    expect(
      buildProductDescription({
        ...macbook,
        description: null,
        priceValidUntil: '2026-12-31',
        retailerCount: 3,
      })
    ).toBe(
      'MacBook Air 13 by Apple — compare prices across 3 retailers, track price history and check the deal score on SmartBuy AI. From $999.'
    );
  });

  it('returns a long recorded description unchanged instead of truncating it', () => {
    const long = 'A'.repeat(170);
    expect(
      buildProductDescription({
        ...macbook,
        description: long,
        priceValidUntil: '2026-12-31',
        retailerCount: 3,
        averageRating: 4.5,
        reviewCount: 12,
      })
    ).toBe(long);
  });
});

const applePage: TaxonomyPageData = {
  kind: 'brand',
  slug: 'apple',
  name: 'Apple',
  description: null,
  products: [
    {
      name: 'MacBook Air 13',
      slug: 'macbook-air-13',
      description: 'Apple MacBook Air 13 with M-series chip.',
      brand: 'Apple',
      category: 'Laptops',
    },
  ],
};

describe('M-02 / L-03 — taxonomy descriptions from real catalog facts', () => {
  it('appends the real product count and names to a recorded brand description', () => {
    const meta = buildTaxonomyMetadata(
      { ...applePage, description: 'Premium consumer electronics and accessories.' },
      SITE
    );
    expect(meta.description).toBe(
      'Premium consumer electronics and accessories. 1 product in the catalog: MacBook Air 13.'
    );
  });

  it('builds the fallback template around the count and names', () => {
    const meta = buildTaxonomyMetadata(applePage, SITE);
    expect(meta.description).toBe(
      'Compare Apple brand products — 1 product in the catalog: MacBook Air 13. Compare prices across retailers and track price history.'
    );
  });

  it('caps the name list at three and says how many more there are', () => {
    const products = [
      { name: 'MacBook Air 13', slug: 'macbook-air-13', description: null, brand: 'Apple', category: 'Laptops' },
      { name: 'Galaxy S24', slug: 'galaxy-s24', description: null, brand: 'Apple', category: 'Smartphones' },
      { name: 'Sony WH-1000XM5', slug: 'sony-wh-1000xm5', description: null, brand: 'Apple', category: 'Headphones' },
      { name: 'iPhone 15', slug: 'iphone-15', description: null, brand: 'Apple', category: 'Smartphones' },
      { name: 'AirPods Pro', slug: 'airpods-pro', description: null, brand: 'Apple', category: 'Headphones' },
    ];
    const meta = buildTaxonomyMetadata(
      { ...applePage, description: 'Apple Inc. products.', products },
      SITE
    );
    expect(meta.description).toBe(
      'Apple Inc. products. 5 products in the catalog: MacBook Air 13, Galaxy S24, Sony WH-1000XM5 and 2 more.'
    );
  });

  it('says honestly when a listing has no products — and invents no names', () => {
    const meta = buildTaxonomyMetadata(
      { ...applePage, products: [] },
      SITE
    );
    expect(meta.description).toBe(
      'No Apple brand products in the SmartBuy AI catalog yet — check back later, or browse the full catalog.'
    );
    expect(meta.description).not.toContain('MacBook');
  });
});

describe('M-04 — search-result pages noindexed when ?q= is present', () => {
  it('adds page-level generateMetadata that noindexes only the ?q= variant', () => {
    const text = readSource('app/search/page.tsx');
    expect(text).toContain('generateMetadata');
    expect(text).toContain('searchParams.q');
    expect(text).toContain('robots: { index: false, follow: true }');
    expect(text).toContain('alternates: { canonical }');
  });

  it('lowers the bare /search sitemap entry from 0.9/daily', () => {
    const text = readSource('app/sitemap.ts');
    expect(text).toContain(
      "{ path: '/search', priority: 0.5, changeFrequency: 'weekly' }"
    );
    expect(text).not.toContain(
      "{ path: '/search', priority: 0.9, changeFrequency: 'daily' }"
    );
  });
});

describe('M-06 — taxonomy sitemap lastmod from real updated_at', () => {
  it('carries the latest product updated_at per listing', () => {
    const entries = buildTaxonomySitemapEntries(SITE, [
      { brand: 'Apple', category: 'Laptops', updated_at: '2026-11-02T07:13:52Z' },
      { brand: 'Apple', category: 'Laptops', updated_at: '2026-11-12T08:00:00Z' },
      { brand: 'Sony', category: 'Headphones', updated_at: '2026-11-05T00:00:00Z' },
    ]);
    expect(
      entries.find((e) => e.url === `${SITE}/brands/apple`)
    ).toEqual({
      url: `${SITE}/brands/apple`,
      changeFrequency: 'weekly',
      priority: 0.6,
      lastModified: '2026-11-12T08:00:00Z',
    });
    expect(
      entries.find((e) => e.url === `${SITE}/categories/laptops`)
        ?.lastModified
    ).toBe('2026-11-12T08:00:00Z');
  });

  it('omits lastModified when no product carries a timestamp', () => {
    const entries = buildTaxonomySitemapEntries(SITE, [
      { brand: 'Apple', category: 'Laptops' },
    ]);
    for (const entry of entries) {
      expect(entry).not.toHaveProperty('lastModified');
    }
  });

  it('ignores an unparseable updated_at instead of trusting it as a date', () => {
    const entries = buildTaxonomySitemapEntries(SITE, [
      { brand: 'Apple', category: 'Laptops', updated_at: 'not-a-date' },
    ]);
    for (const entry of entries) {
      expect(entry).not.toHaveProperty('lastModified');
    }
  });
});

describe('M-10 — bounded generateStaticParams for products/brands/categories', () => {
  it('adds generateStaticParams + dynamicParams + force-dynamic to all three pages', () => {
    for (const file of [
      'app/products/[slug]/page.tsx',
      'app/categories/[slug]/page.tsx',
      'app/brands/[slug]/page.tsx',
    ]) {
      const text = readSource(file);
      expect(text).toContain('generateStaticParams');
      expect(text).toContain('export const dynamicParams = true;');
      expect(text).toContain("export const dynamic = 'force-dynamic';");
    }
    expect(readSource('app/products/[slug]/page.tsx')).toContain(
      'getProductSlugsForStaticParams'
    );
    expect(readSource('app/categories/[slug]/page.tsx')).toContain(
      "getTaxonomySlugsForStaticParams('category')"
    );
    expect(readSource('app/brands/[slug]/page.tsx')).toContain(
      "getTaxonomySlugsForStaticParams('brand')"
    );
  });

  it('bounds the slug lists at 500 with a timeout guard and a fail-open catch', () => {
    const text = readSource('lib/static-params.ts');
    expect(text).toContain('STATIC_PARAMS_LIMIT = 500');
    expect(text).toContain('AbortSignal.timeout(STATIC_PARAMS_TIMEOUT_MS)');
    expect(text).toContain('EXCLUDED_SLUGS');
    expect(text).toMatch(/catch \{\s*return \[\];\s*\}/);
  });

  it(
    'fails open to [] when the database is unreachable (placeholder env)',
    async () => {
      // Concurrent, like the sitemap's own sections: each call is
      // bounded by its 10s abort guard, so the worst case is ~10s.
      const [products, brands, categories] = await Promise.all([
        getProductSlugsForStaticParams(),
        getTaxonomySlugsForStaticParams('brand'),
        getTaxonomySlugsForStaticParams('category'),
      ]);
      expect(products).toEqual([]);
      expect(brands).toEqual([]);
      expect(categories).toEqual([]);
    },
    60_000
  );
});

describe('L-04 — parameterised tool URLs are nofollow', () => {
  it('marks every parameterised tool link nofollow, but not a bare /compare link', () => {
    const html = renderToStaticMarkup(
      React.createElement(ProductTools, {
        products: [
          { id: 'prod-1', name: 'Test Laptop', slug: 'test-laptop' },
        ],
      })
    );
    for (const href of [
      '/tools/compatibility-checker?device=test-laptop',
      '/tools/deal-stacker?product=test-laptop',
      '/tools/energy-cost?product=test-laptop',
      '/tools/negotiation-coach?product=test-laptop',
      '/tools/own-it-check?product=test-laptop',
      '/tools/persona-fit?product=test-laptop',
    ]) {
      expect(html).toContain(`href="${href}" rel="nofollow"`);
    }
    expect(html).toContain('/compare?products=prod-1');
    expect(html).toContain('href="/compare?products=prod-1" rel="nofollow"');
  });

  it('leaves a bare /compare link (no product id) without rel', () => {
    const html = renderToStaticMarkup(
      React.createElement(ProductTools, {
        products: [{ slug: 'test-laptop', name: 'Test Laptop', id: null }],
      })
    );
    expect(html).toContain('href="/compare"');
    expect(html).not.toContain('href="/compare" rel="nofollow"');
  });
});

describe('L-10 (no-change, pinned) — product og:type stays website on Next 13.5.9', () => {
  it('emits openGraph type website: the Metadata type has no product member (tsc TS2322)', () => {
    const meta = buildProductMetadata(macbook, SITE);
    const og = meta.openGraph as { type?: string };
    expect(og.type).toBe('website');
    expect(readSource('lib/product-seo.ts')).toContain(
      "its openGraph.type union has no 'product'"
    );
  });
});

describe('L-11 — gallery hero image is not lazy', () => {
  it('keeps loading=lazy only on the thumbnails, not the hero image', () => {
    const text = readSource('components/products/product-gallery.tsx');
    // Attribute lines only — the Batch 2 comment above the hero
    // image mentions loading="lazy" in prose, so a plain substring
    // count would count the comment too.
    expect(text.match(/^[ \t]+loading="lazy"$/gm)?.length).toBe(1);
    expect(text).toContain('decoding="async"');
    // The hero image block (width 550, the desktop column width)
    // carries no loading attribute at all — it loads eager. (The
    // Batch 2 comment inside the block mentions loading="lazy" in
    // prose, so this matches attribute lines only, not comments.)
    const hero = text.slice(
      text.indexOf('width={550}'),
      text.indexOf('decoding="async"')
    );
    expect(hero).not.toMatch(/^[ \t]+loading=/m);
  });
});

describe('L-14 — search-console doc counts are current', () => {
  it('states the live-verified sitemap total and the real product/blog counts', () => {
    const text = readSource('docs/search-console.md');
    expect(text).toContain('724 URLs');
    expect(text).toContain('10 product pages');
    expect(text).toContain('21 blog posts');
    expect(text).not.toContain('~66 total');
    expect(text).not.toContain('products 11');
  });
});

describe('L-15 — sitemap 500-row caps warn instead of failing silently', () => {
  it('warns in the server logs when either DB query hits exactly 500 rows', () => {
    const text = readSource('app/sitemap.ts');
    expect(text).toContain(
      '[sitemap] product query hit the 500-row cap'
    );
    expect(text).toContain(
      '[sitemap] taxonomy query hit the 500-row cap'
    );
  });
});

describe('M-03 (owner decision, pinned) — /find/ slug collision', () => {
  it('all five colliding slugs exist as curated /find/ terms', () => {
    const slugs = SEARCH_TERMS.map((t) => t.slug);
    for (const slug of [
      'macbook-air-13',
      'dell-xps-13',
      'garmin-venu-3',
      'logitech-mx-master-3s',
      'sony-wh-1000xm5',
    ]) {
      expect(slugs).toContain(slug);
    }
  });
});

describe('L-12 Option B (owner decision 2026-12-01) — hreflang x-default only', () => {
  it('the root layout keeps x-default only — no per-language same-URL alternates', () => {
    const text = readSource('app/layout.tsx');
    expect(text).toContain("'x-default': appConfig.url");
    expect(text).toContain('L-12 Option B');
    // No loop generating per-language alternates, and no language
    // code mapped to the same URL.
    expect(text).not.toContain('for (const lang of SUPPORTED_LANGUAGES)');
    expect(text).not.toMatch(/languageAlternates\['[a-z]{2}'\]/);
    expect(text).not.toMatch(/languageAlternates\[lang\]/);
    // The wave-2 trigger (localized routes + translated content)
    // stays documented.
    expect(text).toContain('wave 2');
  });

  it('the product page keeps x-default only — no per-language same-URL alternates', () => {
    const text = readSource('app/products/[slug]/page.tsx');
    expect(text).toContain(
      "const languages: Record<string, string> = { 'x-default': url };"
    );
    expect(text).toContain('L-12 Option B');
    expect(text).not.toContain('for (const lang of SUPPORTED_LANGUAGES)');
    expect(text).not.toMatch(/languages\['[a-z]{2}'\]/);
    expect(text).not.toMatch(/languages\[lang\]/);
    // Canonical unchanged.
    expect(text).toContain('alternates: { canonical: url, languages }');
  });
});

describe('L-13 (no-change, pinned) — no invented twitter handle', () => {
  it('product metadata still carries no site/creator handle', () => {
    const meta = buildProductMetadata(macbook, SITE);
    const twitter = meta.twitter as { site?: string; creator?: string };
    expect(twitter.site).toBeUndefined();
    expect(twitter.creator).toBeUndefined();
  });
});
