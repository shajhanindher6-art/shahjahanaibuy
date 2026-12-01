/**
 * Programmatic SEO for brand / category listing pages (Section 9, chunk 2).
 *
 * Pure builders + slug resolution — no database, no network — so they
 * run in the plain-Node vitest environment (same split as
 * lib/product-seo.ts vs lib/product-seo-server.ts).
 *
 * DATA RULES (honesty, same as the rest of the SEO layer):
 * - Slugs are derived ONLY from values actually present in the
 *   catalog: the `brands` / `categories` reference rows (via the
 *   same services the /api/v1/brands and /api/v1/categories routes
 *   use) and the `brand` / `category` text columns of real product
 *   rows. Nothing is invented: a brand/category with no products
 *   renders an honest empty state, and a slug that matches neither
 *   a reference row nor any product resolves to null so the page
 *   can 404 (see resolveTaxonomyPage).
 * - The sitemap only ever lists slugs derived from real product
 *   rows, so every sitemap URL has at least one product behind it.
 */

import type { Metadata } from 'next';
import {
  buildBreadcrumbJsonLd,
  buildItemListJsonLd,
  toJsonLdGraph,
} from '@/lib/json-ld';

export type TaxonomyKind = 'brand' | 'category';

/** Minimal product shape a listing page needs (subset of Product). */
export interface TaxonomyProduct {
  name: string;
  slug: string;
  description: string | null;
  brand: string | null;
  category: string | null;
}

/** Minimal reference-row shape (subset of Brand / Category). */
export interface TaxonomyRecord {
  name: string;
  slug: string;
  description: string | null;
}

export interface TaxonomyPageData {
  kind: TaxonomyKind;
  slug: string;
  name: string;
  description: string | null;
  products: TaxonomyProduct[];
}

/** "Apple Inc." -> "apple-inc"; "Home & Garden" -> "home-garden". */
export function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export interface TaxonomySlug {
  name: string;
  slug: string;
}

/**
 * Distinct { name, slug } pairs from raw text values (e.g. every
 * product's `brand` column). Null / blank values are skipped, and
 * names that slugify to the same slug collapse to the first name
 * seen — so the list is derived from the catalog only, never
 * invented. Sorted by name for stable output.
 */
export function deriveTaxonomySlugs(
  values: Array<string | null>
): TaxonomySlug[] {
  const seen = new Map<string, string>();
  for (const value of values) {
    if (!value) continue;
    const name = value.trim();
    if (!name) continue;
    const slug = slugify(name);
    if (!slug) continue;
    if (!seen.has(slug)) seen.set(slug, name);
  }
  return Array.from(seen.entries())
    .map(([slug, name]) => ({ name, slug }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Find the catalog value whose slug matches, or null. */
export function matchTaxonomyName(
  slug: string,
  values: Array<string | null>
): string | null {
  for (const value of values) {
    if (!value) continue;
    if (slugify(value) === slug) return value.trim();
  }
  return null;
}

function productField(product: TaxonomyProduct, kind: TaxonomyKind): string | null {
  return kind === 'brand' ? product.brand : product.category;
}

/**
 * Resolve a /brands/[slug] or /categories/[slug] URL to page data.
 *
 * - `record` is the `brands` / `categories` reference row for the
 *   slug (same lookup the API detail routes do), or null when the
 *   slug is not a reference-row slug.
 * - `products` are the catalog product rows to match against.
 *
 * Returns null when the slug matches nothing at all — the caller
 * 404s. Returns page data with an empty `products` array when the
 * reference row exists but no product carries that brand/category
 * — the caller renders the honest empty state, never invented
 * products. A slug that is only derivable from product rows (no
 * reference row) still resolves, using the product value as the
 * display name.
 */
export function resolveTaxonomyPage(args: {
  kind: TaxonomyKind;
  slug: string;
  record: TaxonomyRecord | null;
  products: TaxonomyProduct[];
}): TaxonomyPageData | null {
  const { kind, slug, record, products } = args;
  const name =
    record?.name ??
    matchTaxonomyName(
      slug,
      products.map((p) => productField(p, kind))
    );
  if (!name) return null;

  // A product matches when its brand/category slugifies to the URL
  // slug — or to the reference row's name, which covers a reference
  // row whose display name differs slightly from the product text
  // (e.g. record "Apple Inc." vs product brand "Apple").
  const accepted = new Set([slug]);
  if (record) accepted.add(slugify(record.name));
  const matched = products.filter((p) => {
    const value = productField(p, kind);
    return value !== null && accepted.has(slugify(value));
  });

  return {
    kind,
    slug,
    name,
    description: record?.description ?? null,
    products: matched,
  };
}

/**
 * Per-page metadata. Title is the bare listing name on purpose:
 * the root layout's title template appends " | SmartBuy AI".
 *
 * SEO Batch 2 (M-02, L-03) — the description is built from real
 * catalog facts only, never invented copy: the recorded
 * reference-row description is kept verbatim as the base (or a
 * generic template when none is recorded), and a sentence carrying
 * the real product count plus the first three real product names
 * is appended — the count alone when the names would push the
 * description past the ~160-character display budget, and nothing
 * at all when even that does not fit. An empty listing (0
 * products) says so honestly instead of claiming products that do
 * not exist. Product names are never truncated or invented.
 */
const META_DESCRIPTION_MAX_LENGTH = 160;

export function buildTaxonomyMetadata(
  page: TaxonomyPageData,
  siteUrl: string
): Metadata {
  const basePath = page.kind === 'brand' ? '/brands' : '/categories';
  const url = `${siteUrl}${basePath}/${page.slug}`;
  const kindLabel = page.kind === 'brand' ? 'brand' : 'category';
  const count = page.products.length;
  const countPhrase =
    count === 0
      ? null
      : `${count} ${count === 1 ? 'product' : 'products'} in the catalog`;
  let description: string;
  if (count === 0) {
    const recorded = page.description?.trim();
    description = recorded
      ? appendWithinBudget(
          recorded,
          `No ${page.name} ${kindLabel} products in the catalog yet.`
        )
      : `No ${page.name} ${kindLabel} products in the SmartBuy AI catalog yet — check back later, or browse the full catalog.`;
  } else if (page.description?.trim()) {
    const base = page.description.trim();
    const shown = page.products.slice(0, 3).map((p) => p.name);
    const more = count - shown.length;
    const names =
      more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
    const withNames = `${base} ${countPhrase}: ${names}.`;
    const countOnly = `${base} ${countPhrase}.`;
    description =
      withNames.length <= META_DESCRIPTION_MAX_LENGTH
        ? withNames
        : countOnly.length <= META_DESCRIPTION_MAX_LENGTH
          ? countOnly
          : base;
  } else {
    const shown = page.products.slice(0, 3).map((p) => p.name);
    const more = count - shown.length;
    const names =
      more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
    const withNames =
      `Compare ${page.name} ${kindLabel} products — ${countPhrase}: ${names}. ` +
      `Compare prices across retailers and track price history.`;
    const countOnly =
      `Compare ${page.name} ${kindLabel} products — ${countPhrase}. ` +
      `Compare prices across retailers and track price history.`;
    description =
      withNames.length <= META_DESCRIPTION_MAX_LENGTH
        ? withNames
        : countOnly;
  }
  return {
    title: `${page.name} products`,
    description,
    alternates: { canonical: url },
    openGraph: {
      title: `${page.name} products — SmartBuy AI`,
      description,
      url,
      type: 'website',
      locale: 'en_US',
    },
    twitter: {
      card: 'summary',
      title: `${page.name} products — SmartBuy AI`,
      description,
      // NOTE: no `site` / `creator` — those need a real @handle
      // and SmartBuy AI has no verified X/Twitter handle on record
      // (same rule as lib/product-seo.ts).
    },
  };
}

/** Append `extra` to `base` only while the result still fits the display budget. */
function appendWithinBudget(base: string, extra: string): string {
  const candidate = `${base} ${extra}`;
  return candidate.length <= META_DESCRIPTION_MAX_LENGTH
    ? candidate
    : base;
}

/**
 * Server-rendered JSON-LD in one `@graph` document: a BreadcrumbList
 * (Home → this listing) always, plus an ItemList of the real product
 * pages when the listing has products. An empty listing emits no
 * ItemList — an empty list would claim products that do not exist.
 */
export function buildTaxonomyJsonLd(
  page: TaxonomyPageData,
  siteUrl: string
): string {
  const breadcrumb = buildBreadcrumbJsonLd(siteUrl, [
    { name: 'Home', path: '/' },
    { name: `${page.name} products` },
  ]);
  if (page.products.length === 0) {
    return toJsonLdGraph(breadcrumb);
  }
  const itemList = buildItemListJsonLd(
    siteUrl,
    page.products.map((p) => ({ name: p.name, path: `/products/${p.slug}` }))
  );
  return toJsonLdGraph(breadcrumb, itemList);
}

export interface TaxonomySitemapEntry {
  url: string;
  changeFrequency: 'weekly';
  priority: number;
  /**
   * SEO Batch 2 (M-06): the latest real `products.updated_at`
   * among the products behind this listing — omitted when no
   * product behind it carries a timestamp. Never fabricated.
   */
  lastModified?: string;
}

/**
 * Sitemap entries for every brand / category slug derived from real
 * product rows — the same style as the product entries in
 * app/sitemap.ts (absolute URL, weekly, 0.6). Slugs come from the
 * products table only, so every URL has at least one product.
 *
 * SEO Batch 2 (M-06): when a row carries `updated_at`, the entry
 * for its listing carries the LATEST such timestamp (a listing's
 * last change is its most recently updated product). Rows without
 * a timestamp contribute no date — the entry then omits
 * lastModified, exactly as the product entries do.
 */
export function buildTaxonomySitemapEntries(
  baseUrl: string,
  products: Array<{
    brand: string | null;
    category: string | null;
    updated_at?: string | null;
  }>
): TaxonomySitemapEntry[] {
  const brands = deriveTaxonomySlugs(products.map((p) => p.brand));
  const categories = deriveTaxonomySlugs(products.map((p) => p.category));
  // Latest recorded update per slug (ISO timestamps compare
  // correctly as strings; an unparseable value is ignored, never
  // trusted as a date).
  const latestBySlug = new Map<string, string>();
  const noteUpdate = (value: string | null, updatedAt?: string | null) => {
    if (!value || !updatedAt) return;
    if (Number.isNaN(Date.parse(updatedAt))) return;
    const slug = slugify(value);
    if (!slug) return;
    const prev = latestBySlug.get(slug);
    if (!prev || updatedAt > prev) latestBySlug.set(slug, updatedAt);
  };
  for (const product of products) {
    noteUpdate(product.brand, product.updated_at);
    noteUpdate(product.category, product.updated_at);
  }
  const entry = (kind: 'brands' | 'categories', slug: string) => ({
    url: `${baseUrl}/${kind}/${slug}`,
    changeFrequency: 'weekly' as const,
    priority: 0.6,
    ...(latestBySlug.has(slug)
      ? { lastModified: latestBySlug.get(slug)! }
      : {}),
  });
  return [
    ...brands.map((b) => entry('brands', b.slug)),
    ...categories.map((c) => entry('categories', c.slug)),
  ];
}
