/**
 * Phase 5 (WS2) — complete image security.
 *
 * Pins the ONE canonical validation policy and every surface it
 * covers, after the Phase 4 audit found 5 ungated render sites
 * and a latent CJ http-image storage gap:
 *
 * - Canonical policy (lib/image-url.ts + lib/image-allowlist.ts):
 *   https-only for external images in public rendering; reject
 *   localhost, private IPs, loopback, link-local, metadata
 *   endpoints (169.254.169.254) and IP literals; reject unsafe /
 *   malformed URLs. `isRenderableImageUrl` is the render gate;
 *   `isAllowedImageHost` (IMAGE_ALLOWED_HOSTS) stays fail-closed
 *   and gates trusted storage uploads only — it is NOT wired into
 *   rendering while unset, by design (validator-only hotlinking).
 * - The 5 previously ungated render sites are gated (source pins
 *   + behavioural tests on the exact values each site receives),
 *   plus 2 more found in this audit: the SerpAPI thumbnail on
 *   /scan and the Article JSON-LD image in lib/json-ld.ts.
 * - CJ http images: the CSV transform and the GraphQL mapper now
 *   store `image_url: null` for an http feed image (row kept,
 *   downgrade recorded as `imageUrlDroppedHttp`), and
 *   comparePrices re-checks every stored image_url at read time.
 * - Product image variants stay https-only (validateRawProduct).
 * - OG / JSON-LD social images stay gated (http rejected).
 *
 * Pure/unit tests only: no database, no network, no file access
 * except reading checked-in source files for the source pins
 * (same pattern as tests/phase4-escape-like.test.ts).
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { validateImageUrl } from '@/lib/image-url';
import {
  getAllowedImageHosts,
  isAllowedImageHost,
  isRenderableImageUrl,
} from '@/lib/image-allowlist';
import {
  isValidFeedImageUrl,
  isValidImageUrl as cjIsValidImageUrl,
  transformFeedRow,
  type FeedRecord,
  type TransformContext,
} from '@/lib/offers/cj-feed-transform';
import {
  toMerchantOfferRow,
  type CjShoppingProduct,
} from '@/lib/offers/cj-graphql';
import { comparePrices } from '@/lib/offers/comparePrices';
import type { MerchantOfferRow } from '@/lib/offers/types';
import { validateRawProduct } from '@/services/pipeline/validation';
import {
  buildProductJsonLd,
  buildProductMetadata,
  type ProductSeoData,
} from '@/lib/product-seo';
import { buildArticleJsonLd } from '@/lib/json-ld';

const repoFile = (...parts: string[]) =>
  readFileSync(join(process.cwd(), ...parts), 'utf8');

// ---------------------------------------------------------------------------
// 1. Canonical policy — the validator itself
// ---------------------------------------------------------------------------

describe('canonical image policy — validateImageUrl (https-only)', () => {
  it('accepts a plain public https image URL', () => {
    expect(validateImageUrl('https://images.example.com/x.jpg').valid).toBe(true);
    expect(validateImageUrl('https://i.ebayimg.com/a.jpg').valid).toBe(true);
  });

  it('rejects http: (downgrade risk — never a stored/rendered image)', () => {
    expect(validateImageUrl('http://images.example.com/x.jpg').valid).toBe(false);
    expect(validateImageUrl('http://i.ebayimg.com/x.jpg').valid).toBe(false);
  });

  it('rejects unsafe schemes: data:, javascript:, blob:, ftp:', () => {
    for (const url of [
      'data:image/png;base64,AAAA',
      'javascript:alert(1)',
      'blob:https://example.com/abc',
      'ftp://example.com/x.jpg',
    ]) {
      expect(validateImageUrl(url).valid).toBe(false);
    }
  });

  it('rejects IP literals — IPv4, IPv6, loopback, private, link-local, metadata', () => {
    for (const url of [
      'https://192.168.1.1/x.jpg',
      'https://10.0.0.5/x.jpg',
      'https://172.16.0.1/x.jpg',
      'https://127.0.0.1/x.jpg',
      'https://[::1]/x.jpg',
      'https://169.254.169.254/latest/meta-data/',
      'https://8.8.8.8/x.jpg',
    ]) {
      expect(validateImageUrl(url).valid).toBe(false);
    }
  });

  it('rejects localhost, bare hostnames, credentials, relative and protocol-relative URLs', () => {
    for (const url of [
      'https://localhost/x.jpg',
      'https://example/x.jpg',
      'https://user:pass@example.com/x.jpg',
      '/images/x.jpg',
      'images/x.jpg',
      '//evil.example.com/x.jpg',
      '',
      'not-a-url',
    ]) {
      expect(validateImageUrl(url).valid).toBe(false);
    }
  });

  it('rejects over-long URLs instead of truncating them', () => {
    expect(validateImageUrl(`https://example.com/${'a'.repeat(2048)}.jpg`).valid).toBe(false);
  });
});

describe('canonical image policy — isRenderableImageUrl (the render gate)', () => {
  it('renders a valid https URL when no hosts are configured (validator-only hotlinking)', () => {
    expect(isRenderableImageUrl('https://images.example.com/x.jpg', [])).toBe(true);
  });

  it('rejects http:, data:, IP literals and credentials even with an empty host list', () => {
    for (const url of [
      'http://images.example.com/x.jpg',
      'data:image/png;base64,AAAA',
      'https://192.168.1.1/x.jpg',
      'https://169.254.169.254/latest/meta-data/',
      'https://user:pass@example.com/x.jpg',
    ]) {
      expect(isRenderableImageUrl(url, [])).toBe(false);
    }
  });

  it('still rejects http: and IP literals on a listed host (allowlist never overrides the validator)', () => {
    expect(isRenderableImageUrl('http://cdn.example.com/x.jpg', ['cdn.example.com'])).toBe(false);
    expect(isRenderableImageUrl('https://192.168.1.1/x.jpg', ['192.168.1.1'])).toBe(false);
    expect(isRenderableImageUrl('https://cdn.example.com/x.jpg', ['cdn.example.com'])).toBe(true);
  });
});

describe('canonical image policy — IMAGE_ALLOWED_HOSTS stays fail-closed', () => {
  it('returns [] when unset and rejects every host (strict tier gates storage uploads only)', () => {
    const saved = process.env.IMAGE_ALLOWED_HOSTS;
    delete process.env.IMAGE_ALLOWED_HOSTS;
    try {
      expect(getAllowedImageHosts()).toEqual([]);
      expect(isAllowedImageHost('https://cdn.example.com/x.jpg')).toBe(false);
      expect(isAllowedImageHost('https://images.unsplash.com/x.jpg')).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.IMAGE_ALLOWED_HOSTS;
      else process.env.IMAGE_ALLOWED_HOSTS = saved;
    }
  });

  it('exact-host only: subdomains never inherit a listing, http never passes', () => {
    const allowed = ['cdn.example.com'];
    expect(isAllowedImageHost('https://cdn.example.com/x.jpg', allowed)).toBe(true);
    expect(isAllowedImageHost('https://evil.cdn.example.com/x.jpg', allowed)).toBe(false);
    expect(isAllowedImageHost('http://cdn.example.com/x.jpg', allowed)).toBe(false);
    expect(isAllowedImageHost('https://cdn.example.com:8443/x.jpg', allowed)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Previously ungated render sites — source pins + behaviour
// ---------------------------------------------------------------------------

describe('previously ungated render sites — the gate is applied at each call site', () => {
  it('smart-deal-widget gates the deal product image', () => {
    const src = repoFile('components', 'deals', 'smart-deal-widget.tsx');
    expect(src).toContain("import { isRenderableImageUrl } from '@/lib/image-allowlist'");
    expect(src).toContain('isRenderableImageUrl(deal.product!.imageUrl)');
  });

  it('recently-viewed-strip gates the history image (localStorage + product_views are stored data, not trusted input)', () => {
    const src = repoFile('components', 'home', 'recently-viewed-strip.tsx');
    expect(src).toContain("import { isRenderableImageUrl } from '@/lib/image-allowlist'");
    expect(src).toContain('isRenderableImageUrl(item.imageUrl)');
  });

  it('product-search-results gates the catalog thumbnail', () => {
    const src = repoFile('components', 'search', 'product-search-results.tsx');
    expect(src).toContain("import { isRenderableImageUrl } from '@/lib/image-allowlist'");
    expect(src).toContain('isRenderableImageUrl(product.imageUrl)');
  });

  it('admin eBay intake gates the listing thumbnail (admin-only is not a bypass)', () => {
    // Auth audit B7 split /admin/intake/ebay into a server wrapper +
    // client component: the gate lives in the client component now,
    // so the pin follows it there (same as the /deals + /search pins).
    const src = repoFile('app', 'admin', 'intake', 'ebay', 'page-client.tsx');
    expect(src).toContain("import { isRenderableImageUrl } from '@/lib/image-allowlist'");
    expect(src).toContain('isRenderableImageUrl(l.imageUrl)');
  });

  it('scan page gates the SerpAPI visual-match thumbnail (6th site, found in this audit)', () => {
    const src = repoFile('app', 'scan', 'page.tsx');
    expect(src).toContain("import { isRenderableImageUrl } from '@/lib/image-allowlist'");
    expect(src).toContain('isRenderableImageUrl(m.thumbnail)');
  });

  it('the 13 previously gated sites still gate (regression pin)', () => {
    // Cycle 5 (M-16/M-20, M-47) split /deals and /search into a
    // server shell + client component: the gates live in the client
    // components now, so the pin follows them there.
    const gated = [
      ['app', 'dashboard', 'chat', 'page.tsx'],
      ['app', 'dashboard', 'recommendations', 'page.tsx'],
      ['app', 'dashboard', 'tracking', 'page.tsx'],
      ['app', 'dashboard', 'page.tsx'],
      ['components', 'deals', 'deals-page-client.tsx'],
      ['components', 'search', 'search-page-client.tsx'],
      ['app', 'page.tsx'],
      ['components', 'products', 'product-card.tsx'],
      ['components', 'products', 'product-gallery.tsx'],
      ['components', 'products', 'product-detail-client.tsx'],
      ['lib', 'product-seo.ts'],
    ];
    for (const parts of gated) {
      expect(repoFile(...parts)).toContain('isRenderableImageUrl(');
    }
  });
});

describe('track ?image= — user-controlled query param, validated before render', () => {
  // The page renders `renderableImage` (isRenderableImageUrl(image))
  // and nothing when the gate fails — an honest empty state, never
  // a broken image or an attacker-chosen URL. The table below is
  // the exact validation path the component uses.
  const cases: Array<[string, boolean]> = [
    ['https://images.example.com/product.jpg', true],
    ['https://i.ebayimg.com/x.jpg', true],
    ['http://images.example.com/product.jpg', false],
    ['data:image/png;base64,AAAA', false],
    ['javascript:alert(1)', false],
    ['https://192.168.1.1/x.jpg', false],
    ['https://127.0.0.1/x.jpg', false],
    ['https://169.254.169.254/latest/meta-data/', false],
    ['https://localhost/x.jpg', false],
    ['/relative/path.jpg', false],
    ['//evil.example.com/x.jpg', false],
    ['https://user:pass@example.com/x.jpg', false],
    ['', false],
  ];

  it.each(cases)('?image=%s renders only when renderable (%s)', (value, expected) => {
    expect(isRenderableImageUrl(value)).toBe(expected);
  });

  it('the page gates ?image= through isRenderableImageUrl and renders the gated value, never the raw param', () => {
    const src = repoFile('app', 'track', 'page.tsx');
    expect(src).toContain("import { isRenderableImageUrl } from '@/lib/image-allowlist'");
    expect(src).toContain('isRenderableImageUrl(image)');
    expect(src).toContain('src={renderableImage}');
    expect(src).not.toContain('src={image}');
  });
});

describe('gated sites — behavioural table on the values each site receives', () => {
  it('merchant http thumbnails do not render; https thumbnails do', () => {
    expect(isRenderableImageUrl('http://i.ebayimg.com/thumb.jpg')).toBe(false);
    expect(isRenderableImageUrl('https://i.ebayimg.com/thumb.jpg')).toBe(true);
  });

  it('SerpAPI thumbnails: http does not render; https does', () => {
    expect(isRenderableImageUrl('http://encrypted-tbn0.gstatic.com/images?q=tbn:x')).toBe(false);
    expect(isRenderableImageUrl('https://encrypted-tbn0.gstatic.com/images?q=tbn:x')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. CJ http storage path — transform (CSV) + mapper (GraphQL) + read path
// ---------------------------------------------------------------------------

const CJ_CTX: TransformContext = {
  network: 'cj',
  advertiserId: '3992613',
  advertiserName: 'DHGate',
  onlyWithGtin: false,
  psaApproved: false,
  syncedAt: '2026-11-21T00:00:00.000Z',
};

function feedRecord(overrides: FeedRecord = {}): FeedRecord {
  return {
    id: 'DH-1',
    title: 'Test Widget',
    description: 'A test widget.',
    link: 'https://example.com/buy/DH-1',
    image_link: 'https://images.example.com/DH-1.jpg',
    availability: 'in stock',
    price: '29.99 USD',
    sale_price: '',
    gtin: '012345678905',
    mpn: 'W-100',
    brand: 'TestBrand',
    google_product_category: 'Electronics',
    product_type: 'Widgets',
    condition: 'new',
    ...overrides,
  };
}

function graphqlProduct(overrides: Partial<CjShoppingProduct> = {}): CjShoppingProduct {
  return {
    id: 'DHG-1001',
    title: 'Wireless Earbuds Pro',
    description: 'Bluetooth earbuds.',
    price: { amount: '49.99', currency: 'USD' },
    salePrice: null,
    availability: 'in stock',
    condition: 'new',
    brand: 'SoundPro',
    gtin: '4006381333931',
    mpn: 'SP-1001',
    identifierExists: true,
    imageLink: 'https://example.com/img1.jpg',
    additional_image_link: null,
    link: 'https://example.com/p1',
    mobile_link: null,
    google_product_category: 'Electronics > Audio',
    product_type: 'Audio',
    item_group_id: null,
    advertiserId: '3992613',
    catalogId: 'DHG-CAT-1',
    itemListId: null,
    linkCode: { clickUrl: 'https://www.dpbolvw.net/click-1001' },
    ...overrides,
  };
}

describe('CJ http storage — isValidFeedImageUrl (the https-only storage rule)', () => {
  it('accepts https, rejects http, data: and IP literals', () => {
    expect(isValidFeedImageUrl('https://images.example.com/a.jpg')).toBe(true);
    expect(isValidFeedImageUrl('http://images.example.com/a.jpg')).toBe(false);
    expect(isValidFeedImageUrl('data:image/png;base64,AAAA')).toBe(false);
    expect(isValidFeedImageUrl('https://192.168.1.1/a.jpg')).toBe(false);
    expect(isValidFeedImageUrl(null)).toBe(false);
  });

  it('the feed-validity check still accepts http (affiliate click-throughs need it) — storage is the layer that enforces https', () => {
    expect(cjIsValidImageUrl('http://images.example.com/a.png')).toBe(true);
    expect(cjIsValidImageUrl('https://images.example.com/a.png')).toBe(true);
    expect(cjIsValidImageUrl('http://localhost/x.jpg')).toBe(false);
  });

  it('the false "https enforced before any URL is stored" claim is corrected, not repeated', () => {
    const src = repoFile('lib', 'offers', 'cj-feed-transform.ts');
    // The old comment concluded "so an http feed image is never
    // served as-is" — that sentence is gone; the new comment names
    // the old claim as FALSE and points at the storage rule.
    expect(src).not.toContain('so an http feed image is never served as-is');
    expect(src).toContain('CORRECTION');
    expect(src).toContain('isValidFeedImageUrl');
  });
});

describe('CJ http storage — transformFeedRow (CSV feed)', () => {
  it('stores an http image_link as NULL and records the downgrade — the row is kept, the http URL is never stored', () => {
    const result = transformFeedRow(
      feedRecord({ image_link: 'http://images.example.com/DH-1.jpg' }),
      CJ_CTX,
    );
    expect(result.skipReason).toBeNull();
    expect(result.row).not.toBeNull();
    expect(result.row?.image_url).toBeNull();
    expect(result.imageUrlDroppedHttp).toBe(true);
    // The offer itself survives: price data is not lost over the image scheme.
    expect(result.row?.price).toBe(29.99);
    expect(result.row?.title).toBe('Test Widget');
  });

  it('stores an https image_link verbatim with the flag false', () => {
    const result = transformFeedRow(feedRecord(), CJ_CTX);
    expect(result.skipReason).toBeNull();
    expect(result.row?.image_url).toBe('https://images.example.com/DH-1.jpg');
    expect(result.imageUrlDroppedHttp).toBe(false);
  });

  it('still accepts an http AFFILIATE link (click-through, never rendered as an image)', () => {
    const result = transformFeedRow(
      feedRecord({ link: 'http://example.com/buy/DH-1' }),
      CJ_CTX,
    );
    expect(result.skipReason).toBeNull();
    expect(result.row?.affiliate_url).toBe('http://example.com/buy/DH-1');
    expect(result.row?.image_url).toBe('https://images.example.com/DH-1.jpg');
  });

  it('still drops the row for a genuinely invalid image (data:, empty, not-a-url, IP literal)', () => {
    for (const imageLink of [
      'data:image/png;base64,AAAA',
      '',
      'not-a-url',
      'https://192.168.1.1/DH-1.jpg',
    ]) {
      const result = transformFeedRow(feedRecord({ image_link: imageLink }), CJ_CTX);
      expect(result.row).toBeNull();
      expect(result.skipReason).toBe('invalid-image');
    }
  });
});

describe('CJ http storage — toMerchantOfferRow (GraphQL)', () => {
  it('stores an http imageLink as NULL and records the downgrade', () => {
    const result = toMerchantOfferRow(
      graphqlProduct({ imageLink: 'http://example.com/img1.jpg' }),
      CJ_CTX,
    );
    expect(result.skipReason).toBeNull();
    expect(result.row).not.toBeNull();
    expect(result.row?.image_url).toBeNull();
    expect(result.imageUrlDroppedHttp).toBe(true);
    expect(result.row?.price).toBe(49.99);
  });

  it('stores an https imageLink verbatim with the flag false', () => {
    const result = toMerchantOfferRow(graphqlProduct(), CJ_CTX);
    expect(result.skipReason).toBeNull();
    expect(result.row?.image_url).toBe('https://example.com/img1.jpg');
    expect(result.imageUrlDroppedHttp).toBe(false);
  });

  it('still drops the row for a genuinely invalid imageLink', () => {
    const result = toMerchantOfferRow(
      graphqlProduct({ imageLink: 'data:image/png;base64,AAAA' }),
      CJ_CTX,
    );
    expect(result.row).toBeNull();
    expect(result.skipReason).toBe('invalid-image');
  });
});

/** Minimal thenable stub of the Supabase query builder (same shape as tests/compare-prices.test.ts). */
class MockQuery {
  private filters: Array<[string, unknown]> = [];
  constructor(private rows: MerchantOfferRow[]) {}
  select(): this {
    return this;
  }
  eq(column: string, value: unknown): this {
    this.filters.push([column, value]);
    return this;
  }
  then(
    resolve: (value: { data: MerchantOfferRow[] | null; error: null }) => void,
  ): void {
    const data = this.rows.filter((row) =>
      this.filters.every(
        ([column, value]) =>
          (row as unknown as Record<string, unknown>)[column] === value,
      ),
    );
    resolve({ data, error: null });
  }
}

function mockClient(rows: MerchantOfferRow[]): SupabaseClient {
  const query = new MockQuery(rows);
  return { from: () => ({ select: () => query }) } as unknown as SupabaseClient;
}

function offerRow(overrides: Partial<MerchantOfferRow> & { price: number }): MerchantOfferRow {
  return {
    network: 'cj',
    advertiser_id: '3992613',
    advertiser_name: 'DHGate',
    external_product_id: 'DH-1',
    gtin: '012345678905',
    mpn: 'W-100',
    brand: 'TestBrand',
    title: 'Test Widget',
    description: null,
    image_url: 'https://images.example.com/DH-1.jpg',
    affiliate_url: 'https://example.com/buy/DH-1',
    sale_price: null,
    currency: 'USD',
    availability: 'in_stock',
    category: 'Electronics',
    is_public_live: true,
    last_synced_at: '2026-11-21T00:00:00.000Z',
    ...overrides,
  };
}

describe('CJ http storage — comparePrices read path (defence in depth)', () => {
  it('nulls a stored http image_url before it can reach a compare UI', async () => {
    const result = await comparePrices(
      { gtin: '012345678905' },
      mockClient([offerRow({ price: 100, image_url: 'http://images.example.com/DH-1.jpg' })]),
    );
    expect(result.offers).toHaveLength(1);
    expect(result.offers[0].image_url).toBeNull();
    expect(result.offers[0].price).toBe(100);
  });

  it('nulls stored IP-literal and data: image URLs', async () => {
    const result = await comparePrices(
      { gtin: '012345678905' },
      mockClient([
        offerRow({ price: 100, external_product_id: 'DH-1', image_url: 'https://192.168.1.1/x.jpg' }),
        offerRow({ price: 110, external_product_id: 'DH-2', image_url: 'data:image/png;base64,AAAA' }),
      ]),
    );
    expect(result.offers.map((o) => o.image_url)).toEqual([null, null]);
  });

  it('passes a stored https image_url through untouched', async () => {
    const result = await comparePrices(
      { gtin: '012345678905' },
      mockClient([offerRow({ price: 100 })]),
    );
    expect(result.offers[0].image_url).toBe('https://images.example.com/DH-1.jpg');
  });
});

// ---------------------------------------------------------------------------
// 4. Product image variants — https-only (confirm, do not loosen)
// ---------------------------------------------------------------------------

describe('product image variants — validateRawProduct stays https-only', () => {
  const base = {
    externalId: 'EXT-1',
    retailerSlug: 'ebay',
    name: 'Test Product',
    price: 10,
    currency: 'USD',
    availability: 'in_stock' as const,
  };

  it('rejects an http: variant imageUrl', () => {
    const result = validateRawProduct({
      ...base,
      variants: [{ name: '16 GB', imageUrl: 'http://example.com/v.jpg' }],
    });
    expect(result.success).toBe(false);
  });

  it('rejects a data: variant imageUrl', () => {
    const result = validateRawProduct({
      ...base,
      variants: [{ name: '16 GB', imageUrl: 'data:image/png;base64,AAAA' }],
    });
    expect(result.success).toBe(false);
  });

  it('accepts an https: variant imageUrl', () => {
    const result = validateRawProduct({
      ...base,
      variants: [{ name: '16 GB', imageUrl: 'https://example.com/v.jpg' }],
    });
    expect(result.success).toBe(true);
  });

  it('rejects an http: top-level images[] entry', () => {
    const result = validateRawProduct({
      ...base,
      images: ['https://example.com/a.jpg', 'http://example.com/b.jpg'],
    });
    expect(result.success).toBe(false);
  });

  it('accepts https: top-level images[] entries', () => {
    const result = validateRawProduct({
      ...base,
      images: ['https://example.com/a.jpg', 'https://example.com/b.jpg'],
    });
    expect(result.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. OG / JSON-LD social images — http rejected (Phase 5 pins)
// ---------------------------------------------------------------------------

function seo(overrides: Partial<ProductSeoData> = {}): ProductSeoData {
  return {
    id: 'prod-1',
    name: 'Test Laptop',
    slug: 'test-laptop',
    description: 'A test laptop.',
    brand: 'TestBrand',
    category: 'Laptops',
    imageUrl: 'https://images.example.com/x.jpg',
    gtin: null,
    imageVerificationStatus: 'unchecked',
    lowestPrice: 999,
    dataFreshness: null,
    priceValidUntil: null,
    inStock: true,
    averageRating: 0,
    reviewCount: 0,
    ...overrides,
  };
}

describe('OG / JSON-LD — social images stay gated', () => {
  it('buildProductMetadata suppresses og:image + twitter:image for an http: image URL', () => {
    const meta = buildProductMetadata(
      seo({ imageUrl: 'http://images.example.com/x.jpg' }),
      'https://example.com',
    );
    expect((meta.openGraph as { images?: unknown }).images).toBeUndefined();
    expect((meta.twitter as { images?: unknown }).images).toBeUndefined();
  });

  it('buildProductMetadata suppresses social images for an IP-literal image URL', () => {
    const meta = buildProductMetadata(
      seo({ imageUrl: 'https://169.254.169.254/x.jpg' }),
      'https://example.com',
    );
    expect((meta.openGraph as { images?: unknown }).images).toBeUndefined();
  });

  it('buildProductMetadata still emits social images for a valid https URL', () => {
    const meta = buildProductMetadata(seo(), 'https://example.com');
    expect((meta.openGraph as { images?: unknown }).images).toEqual([
      { url: 'https://images.example.com/x.jpg', alt: 'Test Laptop' },
    ]);
  });

  it('buildProductJsonLd omits the image for an http: image URL', () => {
    const jsonLd = buildProductJsonLd(
      seo({ imageUrl: 'http://images.example.com/x.jpg' }),
      'https://example.com',
      new Date('2026-11-13T08:00:00.000Z'),
    );
    const doc = JSON.parse(jsonLd);
    const graph = doc['@graph'] as Array<Record<string, unknown>>;
    const product = graph.find((n) => n['@type'] === 'Product') as Record<string, unknown>;
    expect(product.image).toBeUndefined();
  });

  it('buildProductJsonLd carries the image for a valid https URL', () => {
    const jsonLd = buildProductJsonLd(
      seo(),
      'https://example.com',
      new Date('2026-11-13T08:00:00.000Z'),
    );
    const doc = JSON.parse(jsonLd);
    const graph = doc['@graph'] as Array<Record<string, unknown>>;
    const product = graph.find((n) => n['@type'] === 'Product') as Record<string, unknown>;
    expect(product.image).toBe('https://images.example.com/x.jpg');
  });
});

describe('Article JSON-LD — image gated like every other social image', () => {
  const article = (imageUrl?: string | null) => ({
    slug: 'test-post',
    title: 'Test Post',
    excerpt: 'A test post.',
    datePublished: '2026-11-20',
    ...(imageUrl !== undefined ? { imageUrl } : {}),
  });

  it('omits the image for an http: article image URL', () => {
    const out = buildArticleJsonLd('https://example.com', article('http://example.com/a.jpg'));
    expect(out.image).toBeUndefined();
  });

  it('omits the image for an IP-literal article image URL', () => {
    const out = buildArticleJsonLd('https://example.com', article('https://10.0.0.1/a.jpg'));
    expect(out.image).toBeUndefined();
  });

  it('carries the image for a valid https article image URL', () => {
    const out = buildArticleJsonLd('https://example.com', article('https://example.com/a.jpg'));
    expect(out.image).toBe('https://example.com/a.jpg');
  });

  it('omits the image when the post has none', () => {
    const out = buildArticleJsonLd('https://example.com', article());
    expect(out.image).toBeUndefined();
  });
});
