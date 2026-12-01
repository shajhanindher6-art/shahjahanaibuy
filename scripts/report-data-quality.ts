/**
 * Data-quality report — READ-ONLY.
 *
 * Reports the real state of the catalog from the live database:
 * per-product gaps (missing GTIN / model / image / merchant
 * listing / SKU / currency, invalid image or merchant URLs,
 * stale prices, unverified listings, duplicates) plus catalog
 * totals, a deal-expiry watch, and a `likely-demo` heuristic for
 * seed rows that carry no machine-readable demo flag.
 *
 * SELECT-ONLY BY CONSTRUCTION: this file issues read queries only
 * and performs no writes of any kind. The test
 * tests/phase4-data-quality-report.test.ts pins that by reading
 * this file's source. It never touches credentials beyond the
 * standard service client (SUPABASE_SERVICE_ROLE_KEY, read from
 * env by lib/supabase/service.ts) and prints no secret values.
 *
 * Run it (owner machine or any env with the service key):
 *   npm run report:data-quality
 *   npx tsx scripts/report-data-quality.ts --out ./tmp/data-quality.json
 *
 * Flags:
 *   --out <path>      also write the JSON report to this file
 *   --limit <n>       cap rows read per table (default 1000, the
 *                     PostgREST per-request cap; the report says
 *                     when a table hits it)
 *
 * Exit code 0 on a completed report (even when gaps are found —
 * it is a report, not a gate), 1 on a fatal error (no service
 * client, unreadable products table).
 *
 * Defensive reads: migration-gated columns (products.model_number
 * is 055, merchant_products.price_source / verification columns
 * are 045, price_history.source is 057, product_sources.
 * last_fetched_at is 073) may not exist live yet. Each read tries
 * the full column list first and retries with the minimal
 * always-present columns; a section that cannot be read at all is
 * reported as unavailable, never silently treated as empty.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import { validateImageUrl } from '@/lib/image-url';
import { validateMerchantUrl } from '@/lib/verification/merchant-url';
import { normalizeGtin } from '@/lib/gtin';
import { STALE_PRICE_DAYS } from '@/lib/price-freshness';

/** Seed rows carry a 2026-11-02 freshness timestamp; anything
 *  updated before this cutoff with the seed signature is
 *  reported as likely-demo (a heuristic, never proof — the rows
 *  carry no machine-readable demo flag). */
export const SEED_CUTOFF_ISO = '2026-11-03T00:00:00.000Z';

export const DEAL_EXPIRY_WATCH_DAYS = 7;

type Row = Record<string, unknown>;

interface ReportClient {
  from(table: string): {
    select(columns: string): { limit(n: number): PromiseLike<{ data: Row[] | null; error: { message: string } | null }> };
  };
}

export interface ProductGapReport {
  productId: string;
  slug: string;
  name: string;
  brand: string | null;
  missingGtin: boolean;
  modelStatus: 'present' | 'missing' | 'unknown';
  missingImage: boolean;
  invalidImageUrl: boolean;
  invalidGalleryImages: number;
  noMerchantListing: boolean;
  merchantSkuMissing: boolean;
  merchantUrlInvalid: boolean;
  merchantUrlUnknownRetailer: boolean;
  currencyMissing: boolean;
  priceAgeDays: number | null;
  priceStale: boolean;
  priceUnknown: boolean;
  verificationStatus: string | 'unknown';
  noPriceHistory: boolean;
  noProductSource: boolean;
  duplicateGtin: boolean;
  duplicateNameBrand: boolean;
}

export interface DataQualityReport {
  generatedAt: string;
  productsChecked: number;
  totals: Record<string, number>;
  products: ProductGapReport[];
  duplicates: {
    gtin: Array<{ gtin: string; slugs: string[] }>;
    nameBrand: Array<{ key: string; slugs: string[] }>;
  };
  deals: {
    active: number;
    expiringSoon: Array<{ title: string; productSlug: string | null; endAt: string; daysLeft: number }>;
    expired: Array<{ title: string; productSlug: string | null; endAt: string }>;
  };
  likelyDemo: { count: number; slugs: string[] };
  cappedTables: string[];
  unavailable: Record<string, string>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function str(row: Row, key: string): string | null {
  const v = row[key];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function ageDays(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor((nowMs - ms) / DAY_MS));
}

/** One table read: full columns, then the minimal fallback. */
async function readTable(
  client: ReportClient,
  table: string,
  fullColumns: string,
  minimalColumns: string,
  limit: number,
  unavailable: Record<string, string>
): Promise<Row[]> {
  const attempt = async (columns: string) => {
    const { data, error } = await client.from(table).select(columns).limit(limit);
    if (error) throw new Error(error.message);
    return (data ?? []) as Row[];
  };
  try {
    return await attempt(fullColumns);
  } catch (fullError) {
    try {
      const rows = await attempt(minimalColumns);
      unavailable[`${table}.columns`] =
        `full column list unreadable (${(fullError as Error).message}); read with minimal columns`;
      return rows;
    } catch (minimalError) {
      unavailable[table] = (minimalError as Error).message;
      return [];
    }
  }
}

function groupBy<T>(items: T[], keyFn: (item: T) => string | null): Array<{ key: string; items: T[] }> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFn(item);
    if (!key) continue;
    const group = map.get(key) ?? [];
    group.push(item);
    map.set(key, group);
  }
  return [...map.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([key, group]) => ({ key, items: group }));
}

export async function buildDataQualityReport(
  client: ReportClient,
  opts: { limit?: number; now?: Date } = {}
): Promise<DataQualityReport> {
  const limit = opts.limit ?? 1000;
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const unavailable: Record<string, string> = {};
  const cappedTables: string[] = [];

  const products = await readTable(
    client,
    'products',
    'id,slug,name,brand,gtin,model_number,image_url,data_freshness,price_verification_status',
    'id,slug,name,brand,gtin,image_url,data_freshness',
    limit,
    unavailable
  );
  const merchants = await readTable(client, 'merchants', 'id,slug', 'id,slug', limit, unavailable);
  const merchantProducts = await readTable(
    client,
    'merchant_products',
    'product_id,merchant_id,url,merchant_sku,currency_id,price_source,price_verification_status,price_verified_at,updated_at,last_synced_at',
    'product_id,merchant_id,url,merchant_sku,updated_at',
    limit,
    unavailable
  );
  const productImages = await readTable(
    client,
    'product_images',
    'product_id,url',
    'product_id,url',
    limit,
    unavailable
  );
  const productAttributes = await readTable(
    client,
    'product_attributes',
    'product_id,key',
    'product_id,key',
    limit,
    unavailable
  );
  const priceHistory = await readTable(
    client,
    'price_history',
    'product_id,recorded_at',
    'product_id,recorded_at',
    limit,
    unavailable
  );
  const productSources = await readTable(
    client,
    'product_sources',
    'product_id,provider_key,last_fetched_at',
    'product_id,provider_key',
    limit,
    unavailable
  );
  const deals = await readTable(
    client,
    'deals',
    'id,title,product_id,end_at,active',
    'id,title,product_id,end_at,active',
    limit,
    unavailable
  );

  for (const [table, rows] of [
    ['products', products],
    ['merchant_products', merchantProducts],
    ['product_images', productImages],
    ['price_history', priceHistory],
  ] as const) {
    if (rows.length >= limit) cappedTables.push(table);
  }

  const merchantSlugById = new Map<string, string>();
  for (const m of merchants) {
    const id = str(m, 'id');
    const slug = str(m, 'slug');
    if (id && slug) merchantSlugById.set(id, slug);
  }
  const productById = new Map<string, Row>();
  for (const p of products) {
    const id = str(p, 'id');
    if (id) productById.set(id, p);
  }

  const listingsByProduct = new Map<string, Row[]>();
  for (const mp of merchantProducts) {
    const pid = str(mp, 'product_id');
    if (!pid) continue;
    const list = listingsByProduct.get(pid) ?? [];
    list.push(mp);
    listingsByProduct.set(pid, list);
  }
  const imagesByProduct = new Map<string, Row[]>();
  for (const img of productImages) {
    const pid = str(img, 'product_id');
    if (!pid) continue;
    const list = imagesByProduct.get(pid) ?? [];
    list.push(img);
    imagesByProduct.set(pid, list);
  }
  const specCountByProduct = new Map<string, number>();
  for (const attr of productAttributes) {
    const pid = str(attr, 'product_id');
    if (!pid) continue;
    specCountByProduct.set(pid, (specCountByProduct.get(pid) ?? 0) + 1);
  }
  const latestHistoryByProduct = new Map<string, number>();
  for (const point of priceHistory) {
    const pid = str(point, 'product_id');
    const recorded = str(point, 'recorded_at');
    if (!pid || !recorded) continue;
    const ms = Date.parse(recorded);
    if (!Number.isFinite(ms)) continue;
    latestHistoryByProduct.set(pid, Math.max(latestHistoryByProduct.get(pid) ?? 0, ms));
  }
  const hasSourceByProduct = new Set<string>();
  for (const s of productSources) {
    const pid = str(s, 'product_id');
    if (pid) hasSourceByProduct.add(pid);
  }

  const modelColumnReadable = !('products.columns' in unavailable) || products.length === 0 || 'model_number' in (products[0] ?? {});
  const verificationColumnReadable = products.length === 0 || 'price_verification_status' in (products[0] ?? {});

  const gtinDupes = groupBy(products, (p) => normalizeGtin(str(p, 'gtin')));
  const gtinDupeIds = new Set<string>();
  for (const g of gtinDupes) for (const p of g.items) { const id = str(p, 'id'); if (id) gtinDupeIds.add(id); }
  const nameBrandDupes = groupBy(products, (p) => {
    const name = str(p, 'name');
    const brand = str(p, 'brand');
    if (!name) return null;
    return `${name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}|${(brand ?? '').toLowerCase().trim()}`;
  });
  const nameBrandDupeIds = new Set<string>();
  for (const g of nameBrandDupes) for (const p of g.items) { const id = str(p, 'id'); if (id) nameBrandDupeIds.add(id); }

  const perProduct: ProductGapReport[] = products.map((p) => {
    const id = str(p, 'id') ?? '';
    const slug = str(p, 'slug') ?? '';
    const listings = listingsByProduct.get(id) ?? [];
    const gallery = imagesByProduct.get(id) ?? [];
    const imageUrl = str(p, 'image_url');
    const invalidImageUrl = imageUrl !== null && !validateImageUrl(imageUrl).valid;
    const invalidGalleryImages = gallery.filter((g) => !validateImageUrl(str(g, 'url')).valid).length;
    const missingImage = imageUrl === null && gallery.length === 0;

    let merchantUrlInvalid = false;
    let merchantUrlUnknownRetailer = false;
    let merchantSkuMissing = false;
    let currencyMissing = false;
    for (const listing of listings) {
      if (str(listing, 'merchant_sku') === null) merchantSkuMissing = true;
      if (str(listing, 'currency_id') === null) currencyMissing = true;
      const merchantSlug = merchantSlugById.get(str(listing, 'merchant_id') ?? '');
      const check = validateMerchantUrl(merchantSlug ?? null, str(listing, 'url'));
      if (!check.ruleApplied) merchantUrlUnknownRetailer = true;
      else if (!check.valid) merchantUrlInvalid = true;
    }

    const latestHistoryMs = latestHistoryByProduct.get(id);
    const freshnessMs = str(p, 'data_freshness') ? Date.parse(str(p, 'data_freshness')!) : NaN;
    const observedMs = Math.max(
      latestHistoryMs ?? 0,
      Number.isFinite(freshnessMs) ? freshnessMs : 0
    );
    const priceAgeDays = observedMs > 0 ? Math.max(0, Math.floor((nowMs - observedMs) / DAY_MS)) : null;

    const statusRaw = verificationColumnReadable ? str(p, 'price_verification_status') : null;
    return {
      productId: id,
      slug,
      name: str(p, 'name') ?? '',
      brand: str(p, 'brand'),
      missingGtin: str(p, 'gtin') === null,
      modelStatus: !modelColumnReadable
        ? 'unknown'
        : 'model_number' in p && str(p, 'model_number') !== null
          ? 'present'
          : 'missing',
      missingImage,
      invalidImageUrl,
      invalidGalleryImages,
      noMerchantListing: listings.length === 0,
      merchantSkuMissing,
      merchantUrlInvalid,
      merchantUrlUnknownRetailer,
      currencyMissing,
      priceAgeDays,
      priceStale: priceAgeDays !== null && priceAgeDays > STALE_PRICE_DAYS,
      priceUnknown: priceAgeDays === null,
      verificationStatus: verificationColumnReadable ? (statusRaw ?? 'unverified') : 'unknown',
      noPriceHistory: latestHistoryMs === undefined,
      noProductSource: !hasSourceByProduct.has(id),
      duplicateGtin: gtinDupeIds.has(id),
      duplicateNameBrand: nameBrandDupeIds.has(id),
    };
  });

  const totals: Record<string, number> = {
    products: perProduct.length,
    missingGtin: perProduct.filter((p) => p.missingGtin).length,
    modelMissing: perProduct.filter((p) => p.modelStatus === 'missing').length,
    modelUnknown: perProduct.filter((p) => p.modelStatus === 'unknown').length,
    missingImage: perProduct.filter((p) => p.missingImage).length,
    invalidImageUrl: perProduct.filter((p) => p.invalidImageUrl).length,
    invalidGalleryImages: perProduct.reduce((n, p) => n + p.invalidGalleryImages, 0),
    noMerchantListing: perProduct.filter((p) => p.noMerchantListing).length,
    merchantSkuMissing: perProduct.filter((p) => p.merchantSkuMissing).length,
    merchantUrlInvalid: perProduct.filter((p) => p.merchantUrlInvalid).length,
    merchantUrlUnknownRetailer: perProduct.filter((p) => p.merchantUrlUnknownRetailer).length,
    currencyMissing: perProduct.filter((p) => p.currencyMissing).length,
    priceStale: perProduct.filter((p) => p.priceStale).length,
    priceUnknown: perProduct.filter((p) => p.priceUnknown).length,
    verified: perProduct.filter((p) => p.verificationStatus === 'verified').length,
    verificationUnknown: perProduct.filter((p) => p.verificationStatus === 'unknown').length,
    noPriceHistory: perProduct.filter((p) => p.noPriceHistory).length,
    noProductSource: perProduct.filter((p) => p.noProductSource).length,
    duplicateGtin: perProduct.filter((p) => p.duplicateGtin).length,
    duplicateNameBrand: perProduct.filter((p) => p.duplicateNameBrand).length,
    specsPresent: [...specCountByProduct.keys()].length,
  };

  // Deal-expiry watch: active deals ending within the watch window,
  // plus any that already ended while still marked active.
  const activeDeals = deals.filter((d) => d.active === true);
  const expiringSoon: DataQualityReport['deals']['expiringSoon'] = [];
  const expired: DataQualityReport['deals']['expired'] = [];
  for (const d of activeDeals) {
    const endAt = str(d, 'end_at');
    if (!endAt) continue;
    const endMs = Date.parse(endAt);
    if (!Number.isFinite(endMs)) continue;
    const productSlug = productById.get(str(d, 'product_id') ?? '')?.slug as string | undefined ?? null;
    const title = str(d, 'title') ?? '(untitled deal)';
    if (endMs < nowMs) {
      expired.push({ title, productSlug, endAt });
    } else if (endMs - nowMs <= DEAL_EXPIRY_WATCH_DAYS * DAY_MS) {
      expiringSoon.push({ title, productSlug, endAt, daysLeft: Math.floor((endMs - nowMs) / DAY_MS) });
    }
  }

  // Likely-demo heuristic (NOT proof): a merchant row that looks
  // exactly like the seed — manual-intake provenance, no SKU, last
  // touched before the seed cutoff. Real rows that were genuinely
  // entered by hand before the cutoff would match too; the report
  // lists the slugs so a human can confirm.
  const likelyDemoSlugs = new Set<string>();
  for (const mp of merchantProducts) {
    if (str(mp, 'price_source') !== 'manual-intake') continue;
    if (str(mp, 'merchant_sku') !== null) continue;
    const updatedAt = str(mp, 'updated_at');
    if (!updatedAt || updatedAt >= SEED_CUTOFF_ISO) continue;
    const product = productById.get(str(mp, 'product_id') ?? '');
    const slug = product ? (str(product, 'slug') ?? null) : null;
    if (slug) likelyDemoSlugs.add(slug);
  }

  return {
    generatedAt: now.toISOString(),
    productsChecked: perProduct.length,
    totals,
    products: perProduct,
    duplicates: {
      gtin: gtinDupes.map((g) => ({
        gtin: g.key,
        slugs: g.items.map((p) => str(p, 'slug') ?? ''),
      })),
      nameBrand: nameBrandDupes.map((g) => ({
        key: g.key,
        slugs: g.items.map((p) => str(p, 'slug') ?? ''),
      })),
    },
    deals: { active: activeDeals.length, expiringSoon, expired },
    likelyDemo: { count: likelyDemoSlugs.size, slugs: [...likelyDemoSlugs].sort() },
    cappedTables,
    unavailable,
  };
}

function printHumanSummary(report: DataQualityReport): void {
  // eslint-disable-next-line no-console
  console.log(`[data-quality] generated ${report.generatedAt} — ${report.productsChecked} product(s) checked`);
  for (const [key, value] of Object.entries(report.totals)) {
    // eslint-disable-next-line no-console
    console.log(`[data-quality]   ${key}: ${value}`);
  }
  if (report.deals.expiringSoon.length > 0) {
    for (const d of report.deals.expiringSoon) {
      // eslint-disable-next-line no-console
      console.log(`[data-quality]   DEAL EXPIRING SOON: "${d.title}" (${d.productSlug ?? 'no product'}) ends ${d.endAt} — ${d.daysLeft}d left`);
    }
  }
  if (report.deals.expired.length > 0) {
    for (const d of report.deals.expired) {
      // eslint-disable-next-line no-console
      console.log(`[data-quality]   DEAL EXPIRED (still active): "${d.title}" (${d.productSlug ?? 'no product'}) ended ${d.endAt}`);
    }
  }
  if (report.likelyDemo.count > 0) {
    // eslint-disable-next-line no-console
    console.log(`[data-quality]   LIKELY DEMO (heuristic, confirm by hand): ${report.likelyDemo.slugs.join(', ')}`);
  }
  if (report.cappedTables.length > 0) {
    // eslint-disable-next-line no-console
    console.log(`[data-quality]   CAPPED at the read limit: ${report.cappedTables.join(', ')} — re-run with a higher --limit`);
  }
  for (const [section, message] of Object.entries(report.unavailable)) {
    // eslint-disable-next-line no-console
    console.log(`[data-quality]   UNAVAILABLE: ${section}: ${message}`);
  }
  const flagged = report.products.filter(
    (p) =>
      p.missingGtin ||
      p.modelStatus === 'missing' ||
      p.missingImage ||
      p.invalidImageUrl ||
      p.invalidGalleryImages > 0 ||
      p.noMerchantListing ||
      p.merchantSkuMissing ||
      p.merchantUrlInvalid ||
      p.currencyMissing ||
      p.priceStale ||
      p.priceUnknown ||
      p.verificationStatus !== 'verified' ||
      p.noPriceHistory ||
      p.noProductSource ||
      p.duplicateGtin ||
      p.duplicateNameBrand
  );
  for (const p of flagged) {
    const flags: string[] = [];
    if (p.missingGtin) flags.push('no-gtin');
    if (p.modelStatus === 'missing') flags.push('no-model');
    if (p.modelStatus === 'unknown') flags.push('model-unknown');
    if (p.missingImage) flags.push('no-image');
    if (p.invalidImageUrl) flags.push('bad-image-url');
    if (p.invalidGalleryImages > 0) flags.push(`bad-gallery-images:${p.invalidGalleryImages}`);
    if (p.noMerchantListing) flags.push('no-listing');
    if (p.merchantSkuMissing) flags.push('no-sku');
    if (p.merchantUrlInvalid) flags.push('bad-merchant-url');
    if (p.merchantUrlUnknownRetailer) flags.push('merchant-url-unchecked');
    if (p.currencyMissing) flags.push('no-currency');
    if (p.priceStale) flags.push(`stale:${p.priceAgeDays}d`);
    if (p.priceUnknown) flags.push('price-age-unknown');
    if (p.verificationStatus !== 'verified') flags.push(`status:${p.verificationStatus}`);
    if (p.noPriceHistory) flags.push('no-price-history');
    if (p.noProductSource) flags.push('no-product-source');
    if (p.duplicateGtin) flags.push('dup-gtin');
    if (p.duplicateNameBrand) flags.push('dup-name-brand');
    // eslint-disable-next-line no-console
    console.log(`[data-quality]   ${p.slug}: ${flags.join(' ')}`);
  }
}

function getArg(argv: string[], name: string, fallback: string): string {
  const idx = argv.indexOf(name);
  return idx >= 0 && argv[idx + 1] !== undefined ? argv[idx + 1]! : fallback;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const out = getArg(argv, '--out', '');
  const limitRaw = getArg(argv, '--limit', '1000');
  const limit = Number(limitRaw);
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error(`--limit must be a positive integer, got "${limitRaw}"`);
  }
  const supabase = createSupabaseServiceClient();
  if (!supabase) {
    throw new Error(
      'Supabase service client is not configured (SUPABASE_SERVICE_ROLE_KEY is missing). ' +
        'Set the key in the shell env and re-run — the script reads only.'
    );
  }
  const report = await buildDataQualityReport(supabase as unknown as ReportClient, { limit });
  printHumanSummary(report);
  if (out) {
    const outPath = path.resolve(out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    // eslint-disable-next-line no-console
    console.log(`[data-quality] JSON report written to ${outPath}`);
  } else {
    // eslint-disable-next-line no-console
    console.log(`[data-quality] JSON: ${JSON.stringify(report)}`);
  }
}

// Run as a CLI script (not when imported by tests).
if (process.argv[1]?.endsWith('report-data-quality.ts')) {
  main().catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.error(`[data-quality] FATAL: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
