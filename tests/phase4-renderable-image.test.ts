/**
 * Phase 4 (Audit 3) — the render gate: `isRenderableImageUrl`
 * (lib/image-allowlist.ts) + its wiring into OG / JSON-LD
 * (lib/product-seo.ts).
 *
 * The gate is the single choke point for putting a stored image
 * URL in front of a visitor or a crawler: canonical validator
 * (https-only, no IP literal, no credentials) AND, when hosts are
 * configured, the allowlist. When no hosts are configured it is
 * validator-only — the allowlist is unconfigured, and wiring its
 * fail-closed empty list into rendering would blank every image.
 *
 * The render sites themselves (ProductGallery, ProductCard,
 * homepage, search, deals, review photos, dashboard pages) are
 * covered by the same helper; their behaviour is the helper's
 * behaviour, pinned here, plus the SEO gating pinned below.
 */
import { describe, expect, it } from 'vitest';
import { isRenderableImageUrl } from '@/lib/image-allowlist';
import {
  buildProductJsonLd,
  buildProductMetadata,
  type ProductSeoData,
} from '@/lib/product-seo';

describe('isRenderableImageUrl — validator-only when no hosts configured', () => {
  // Explicit [] = "no hosts configured" (same as IMAGE_ALLOWED_HOSTS
  // unset). The gate must NOT be fail-closed here — that is the
  // storage-upload rule, not the render rule.
  it('renders a plain public https URL', () => {
    expect(isRenderableImageUrl('https://images.example.com/x.jpg', [])).toBe(true);
  });

  it('rejects http:, unsafe schemes, credentials, IP literals', () => {
    expect(isRenderableImageUrl('http://example.com/x.jpg', [])).toBe(false);
    expect(isRenderableImageUrl('data:image/png;base64,AAAA', [])).toBe(false);
    expect(isRenderableImageUrl('javascript:alert(1)', [])).toBe(false);
    expect(isRenderableImageUrl('https://user:pass@example.com/x.jpg', [])).toBe(false);
    expect(isRenderableImageUrl('https://192.168.1.1/x.jpg', [])).toBe(false);
    expect(isRenderableImageUrl('https://127.0.0.1/x.jpg', [])).toBe(false);
    expect(isRenderableImageUrl('https://8.8.8.8/x.jpg', [])).toBe(false);
    expect(isRenderableImageUrl('https://[::1]/x.jpg', [])).toBe(false);
    expect(isRenderableImageUrl('https://169.254.169.254/x.jpg', [])).toBe(false);
  });

  it('rejects non-URLs, empty and relative values', () => {
    expect(isRenderableImageUrl(null, [])).toBe(false);
    expect(isRenderableImageUrl(undefined, [])).toBe(false);
    expect(isRenderableImageUrl('', [])).toBe(false);
    expect(isRenderableImageUrl('/images/x.jpg', [])).toBe(false);
    expect(isRenderableImageUrl('//example.com/x.jpg', [])).toBe(false);
  });
});

describe('isRenderableImageUrl — strict when hosts are configured', () => {
  it('renders only a listed host, exactly', () => {
    expect(isRenderableImageUrl('https://cdn.example.com/x.jpg', ['cdn.example.com'])).toBe(true);
    expect(isRenderableImageUrl('https://other.example.com/x.jpg', ['cdn.example.com'])).toBe(false);
    expect(isRenderableImageUrl('https://cdn.example.com.evil.com/x.jpg', ['cdn.example.com'])).toBe(false);
    expect(isRenderableImageUrl('https://evil.cdn.example.com/x.jpg', ['cdn.example.com'])).toBe(false);
  });

  it('still rejects http: and IP literals on a listed host', () => {
    expect(isRenderableImageUrl('http://cdn.example.com/x.jpg', ['cdn.example.com'])).toBe(false);
    expect(isRenderableImageUrl('https://192.168.1.1/x.jpg', ['192.168.1.1'])).toBe(false);
  });

  it('matches case- and port-insensitively', () => {
    expect(isRenderableImageUrl('https://CDN.EXAMPLE.COM/x.jpg', ['cdn.example.com'])).toBe(true);
    expect(isRenderableImageUrl('https://cdn.example.com:8443/x.jpg', ['cdn.example.com'])).toBe(true);
  });
});

const seo = (overrides: Partial<ProductSeoData> = {}): ProductSeoData => ({
  id: 'p-1',
  name: 'Test Laptop',
  slug: 'test-laptop',
  description: 'A test laptop.',
  brand: 'Acme',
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
});

describe('buildProductMetadata — render gate on og:image / twitter:image', () => {
  it('suppresses social images for an http: image URL (was advertised unchecked)', () => {
    const meta = buildProductMetadata(
      seo({ imageUrl: 'http://images.example.com/x.jpg' }),
      'https://example.com'
    );
    expect((meta.openGraph as { images?: unknown }).images).toBeUndefined();
    expect((meta.twitter as { images?: unknown }).images).toBeUndefined();
  });

  it('suppresses social images for an IP-literal image URL', () => {
    const meta = buildProductMetadata(
      seo({ imageUrl: 'https://192.168.1.1/x.jpg' }),
      'https://example.com'
    );
    expect((meta.openGraph as { images?: unknown }).images).toBeUndefined();
  });

  it('still emits social images for a valid https URL', () => {
    const meta = buildProductMetadata(seo(), 'https://example.com');
    expect((meta.openGraph as { images?: unknown }).images).toEqual([
      { url: 'https://images.example.com/x.jpg', alt: 'Test Laptop' },
    ]);
  });
});

describe('buildProductJsonLd — render gate on the Product image', () => {
  const productNode = (jsonLd: string) => {
    const doc = JSON.parse(jsonLd);
    const graph = doc['@graph'] as Array<Record<string, unknown>>;
    return graph.find((n) => n['@type'] === 'Product') as Record<string, unknown>;
  };

  it('omits the image for an http: image URL (was carried with no gate)', () => {
    const jsonLd = buildProductJsonLd(
      seo({ imageUrl: 'http://images.example.com/x.jpg' }),
      'https://example.com',
      new Date('2026-11-13T08:00:00.000Z')
    );
    expect(productNode(jsonLd).image).toBeUndefined();
  });

  it('carries the image for a valid https URL', () => {
    const jsonLd = buildProductJsonLd(
      seo(),
      'https://example.com',
      new Date('2026-11-13T08:00:00.000Z')
    );
    expect(productNode(jsonLd).image).toBe('https://images.example.com/x.jpg');
  });
});
