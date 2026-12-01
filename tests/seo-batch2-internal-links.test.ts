/**
 * SEO Batch 2 (H-03) — internal-link orphans, regression tests.
 *
 * Pins the three links this batch added, plus the invariant that
 * makes the product-page badge links safe:
 *
 * 1. Product page brand/category badges link to /brands/[slug] and
 *    /categories/[slug] (components/products/product-detail-client.tsx).
 *    The target exists by construction: resolveTaxonomyPage resolves
 *    any slug derived from a product row's own brand/category text,
 *    so a product that renders can never link to a 404 taxonomy page.
 *    Tested here as the slug -> resolve round-trip, plus a source pin
 *    that the badge JSX actually carries the two Link hrefs (the full
 *    ProductDetailClient is too heavy to render in a unit test — it
 *    fetches product/prices/reviews/merchants on mount).
 * 2. /deals deal cards link to their product page with a real <a>
 *    (components/deals/deals-page-client.tsx DealCard). Before this
 *    batch the card navigated only via router.push, which crawlers
 *    cannot follow — /deals linked to zero product pages in SSR HTML.
 *    Render-tested with the same stub pattern as
 *    tests/amazon-tag-footer-disclosure.test.ts.
 * 3. Footer links the /stores hub (components/layout/site-footer.tsx),
 *    which was previously reachable only via the sitemap / direct URL.
 *    Render-tested; /find is asserted alongside it (already linked).
 *
 * No DB, no network: fixtures only, never the live catalog values.
 * The slug examples below are synthetic test strings, not products.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: React.ReactNode;
  } & Record<string, unknown>) =>
    React.createElement('a', { href, ...props }, children),
}));

vi.mock('next/image', () => ({
  default: ({
    src,
    alt,
    ...props
  }: {
    src: string;
    alt?: string;
  } & Record<string, unknown>) =>
    // eslint-disable-next-line @next/next/no-img-element
    React.createElement('img', { src, alt: alt ?? '', ...props }),
}));

vi.mock('@/components/layout/site-header', () => ({
  SiteHeader: () => null,
}));

vi.mock('@/components/region/region-provider', () => ({
  useRegion: () => ({
    language: 'en',
    region: { code: 'US', currency: 'USD' },
    detectedCountryCode: 'US',
    source: 'default',
  }),
}));

vi.mock('@/components/home/newsletter-capture', () => ({
  NewsletterCapture: () => null,
}));

// DealCard's price/freshness children are not under test here —
// stub them so the card render covers the link, not the FX fetch.
vi.mock('@/components/region/price', () => ({
  Price: ({ usd }: { usd: number }) =>
    React.createElement('span', null, `$${usd}`),
}));

vi.mock('@/components/products/stale-price-badge', () => ({
  StalePriceBadge: () => null,
}));

// Imported after the mocks so the components use the fakes.
import { SiteFooter } from '@/components/layout/site-footer';
import {
  DealCard,
  type RankedDeal,
} from '@/components/deals/deals-page-client';
import {
  resolveTaxonomyPage,
  slugify,
  type TaxonomyProduct,
} from '@/lib/brand-category-seo';

const repoRoot = join(__dirname, '..');

function readSource(relPath: string): string {
  return readFileSync(join(repoRoot, relPath), 'utf8');
}

describe('SEO Batch 2 (H-03) — product badge links resolve', () => {
  const products: TaxonomyProduct[] = [
    {
      name: 'Test Laptop 13',
      slug: 'test-laptop-13',
      description: null,
      brand: 'TestBrand',
      category: 'Laptops',
    },
    {
      name: 'Test Kettle',
      slug: 'test-kettle',
      description: null,
      brand: 'Home & Garden Co.',
      category: 'Home & Garden',
    },
  ];

  it.each([
    ['brand', 'TestBrand', 'testbrand'],
    ['brand', 'Home & Garden Co.', 'home-garden-co'],
    ['category', 'Laptops', 'laptops'],
    ['category', 'Home & Garden', 'home-garden'],
  ] as const)(
    'slugify(%s %s) -> /%s resolves to a taxonomy page',
    (kind, value, slug) => {
      expect(slugify(value)).toBe(slug);
      const page = resolveTaxonomyPage({
        kind: kind as 'brand' | 'category',
        slug,
        record: null,
        products,
      });
      expect(page).not.toBeNull();
      expect(page?.name).toBe(value);
    }
  );

  it('a slug matching no product row and no reference row resolves to null (no invented target)', () => {
    expect(
      resolveTaxonomyPage({
        kind: 'brand',
        slug: 'no-such-brand',
        record: null,
        products,
      })
    ).toBeNull();
  });

  it('product-detail-client.tsx links the brand and category badges', () => {
    const src = readSource('components/products/product-detail-client.tsx');
    expect(src).toContain('href={`/brands/${slugify(product.brand)}`}');
    expect(src).toContain('href={`/categories/${slugify(product.category)}`}');
  });
});

describe('SEO Batch 2 (H-03) — /deals cards link to product pages', () => {
  const dealWithProduct: RankedDeal = {
    id: 'ranked-1',
    dealId: 'deal-1',
    productId: 'product-1',
    dealType: 'fixed',
    aiScore: 80,
    discountPercentage: null,
    savingsAmount: 100,
    currentPrice: 899,
    isFeatured: false,
    rankedAt: new Date().toISOString(),
    deal: {
      id: 'deal-1',
      title: 'Test Laptop 13 deal',
      description: null,
      dealType: 'fixed',
      discountType: 'fixed',
      discountValue: 100,
      startAt: new Date().toISOString(),
      endAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      couponCode: null,
      url: null,
      active: true,
    },
    product: {
      id: 'product-1',
      name: 'Test Laptop 13',
      slug: 'test-laptop-13',
      brand: 'TestBrand',
      category: 'Laptops',
      imageUrl: null,
      dataFreshness: null,
    },
  };

  it('renders a real <a href="/products/[slug]"> on the deal title', () => {
    const html = renderToStaticMarkup(
      React.createElement(DealCard, {
        deal: dealWithProduct,
        onClick: () => {},
      })
    );
    expect(html).toContain('href="/products/test-laptop-13"');
    expect(html).toContain('Test Laptop 13 deal');
  });

  it('renders no product link for a product-less deal row', () => {
    const html = renderToStaticMarkup(
      React.createElement(DealCard, {
        deal: { ...dealWithProduct, product: null },
        onClick: () => {},
      })
    );
    expect(html).not.toContain('/products/');
  });
});

describe('SEO Batch 2 (H-03) — footer links the /stores hub', () => {
  it('renders /stores and /find hub links', () => {
    const html = renderToStaticMarkup(React.createElement(SiteFooter));
    expect(html).toContain('href="/stores"');
    expect(html).toContain('href="/find"');
  });
});
