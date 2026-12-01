/**
 * Section 20, §12 #69/#70 — admin catalog data access.
 *
 * The read/write side for /admin/products (list / edit / delete)
 * and /admin/products/review (duplicate candidates, missing specs,
 * image status, price history). All functions take the service-role
 * client — the pages run under /admin/layout.tsx (server-side admin
 * guard) and the API routes under requireAdmin — AND, since Task 12
 * (F6/H-6), every admin-only function ALSO re-verifies the admin
 * itself: each takes a required `opts: AdminServiceOptions` and
 * calls `assertAdminServiceAccess` before touching any table, so
 * a route/page guard regression (or a future unguarded caller)
 * cannot reach the data. The check re-reads the live role from
 * the database on every call, so a revoked admin is denied
 * immediately. The three exceptions are deliberate:
 * `getProductQualityContexts` is a shared read (the public
 * product page calls it with its session client, RLS-filtered);
 * the three validators are pure (no database access); and
 * `scanDuplicateCandidates` is internal (covered by the
 * `listDuplicateCandidates` gate that calls it).
 *
 * Differences from the public reader (services/products.ts):
 * - NO published-only filter: pending / rejected rows are visible
 *   to admins (that is the point of the review queues).
 * - NO sample-laptop exclusion: the health-check row is a real row
 *   and an admin should see it.
 * - Writes exist: PATCH (validated field list) and DELETE, which
 *   is a SOFT delete (deleted_at) — catalog rows are never hard
 *   deleted, so a mistaken delete is reversible from the database.
 * - Same 42703 retry as the public reader: while migration 045 is
 *   unapplied the status / price_verification_status columns do
 *   not exist; the list/get fall back to the legacy column list
 *   and report `columnsMissing: true` instead of failing.
 *
 * Duplicate candidates (§12 #70): the review view calls
 * `listDuplicateCandidates` here, which FIRST tries
 * `findDuplicateCandidates` from services/pipeline/deduplication.ts
 * — a pure sweep over the product list (GTIN → exact name+brand →
 * fuzzy name within brand, §12 #9) — and falls back to the
 * in-service scan below when that helper cannot run. The `source`
 * field in the result says which path ran, so the page — and this
 * report — can state the dependency honestly.
 */

import type { AnySupabaseClient } from '@/lib/supabase/types';
import { logger } from '@/lib/config/logger';
import { validateGtin } from '@/lib/gtin';
import {
  normalizePriceVerificationStatus,
  normalizeProductStatus,
  PRICE_VERIFICATION_STATUSES,
  PRODUCT_STATUSES,
  type PriceVerificationStatus,
  type ProductStatus,
} from './price-verification';
import {
  computeProductQualityScore,
  getDataQualityState,
  isValidGtin,
  type DataQualityState,
  type QualityScoreContext,
} from './product-quality-score';
import { getFreshnessStatus } from '@/lib/price-freshness';
import { validateImageUrl } from '@/lib/image-url';
import { checkImageAccessible } from '@/services/pipeline/image-processing';
import {
  deleteProductSpecs,
  listProductSpecsWithAttribution,
  replaceProductSpecs,
  type StoredProductSpec,
} from './product-attributes';
import {
  assessSpecCompleteness,
  listCategoriesWithoutSpecTemplates,
  specKeysForCategory,
  validateSpecEntries,
  type SpecEntryInput,
} from '@/lib/spec-templates';
import { escapeLike } from './admin';
import { assertAdminServiceAccess, type AdminServiceOptions } from '@/lib/admin-role';
import type {
  DuplicateCandidate as SweepCandidate,
  DuplicateSweepProduct,
} from './pipeline/deduplication';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AdminProduct {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  imageUrl: string | null;
  gtin: string | null;
  confidenceScore: number;
  dataFreshness: string;
  createdAt: string;
  updatedAt: string;
  status: ProductStatus;
  priceVerificationStatus: PriceVerificationStatus;
  priceVerifiedAt: string | null;
}

interface AdminProductRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  image_url: string | null;
  gtin: string | null;
  confidence_score: number;
  data_freshness: string;
  created_at: string;
  updated_at: string;
  status?: string | null;
  price_verification_status?: string | null;
  price_verified_at?: string | null;
}

const ADMIN_PRODUCT_COLUMNS =
  'id, name, slug, description, brand, category, image_url, gtin, confidence_score, data_freshness, created_at, updated_at, status, price_verification_status, price_verified_at';
const ADMIN_PRODUCT_COLUMNS_LEGACY =
  'id, name, slug, description, brand, category, image_url, gtin, confidence_score, data_freshness, created_at, updated_at';

function isUndefinedColumnError(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '42703';
}

function mapAdminProduct(row: AdminProductRow): AdminProduct {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    brand: row.brand,
    category: row.category,
    imageUrl: row.image_url,
    gtin: row.gtin,
    confidenceScore: row.confidence_score,
    dataFreshness: row.data_freshness,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status: normalizeProductStatus(row.status),
    priceVerificationStatus: normalizePriceVerificationStatus(row.price_verification_status),
    priceVerifiedAt: row.price_verified_at ?? null,
  };
}

// ---------------------------------------------------------------------------
// List / get
// ---------------------------------------------------------------------------

export interface ListAdminProductsOptions {
  search?: string;
  status?: string;
  verification?: string;
  page?: number;
  pageSize?: number;
  /**
   * Final 100%, F-P2-44 — quality filters. `quality` is the
   * 5-state data-quality taxonomy value (verified / partial /
   * unverified / stale / missing); `missing` is a missing-field
   * filter ('specs' | 'image' | 'gtin' | 'history'); `stale`
   * keeps only products whose price is stale; `noImage` /
   * `noGtin` keep only products with no image / no GTIN.
   * Unlike `status` / `verification` (DB predicates, inert while
   * 045 is unapplied), these are computed from stored fields via
   * the same scorer + taxonomy the product rows render, so they
   * work on the live catalog today.
   */
  quality?: string;
  missing?: string;
  stale?: boolean;
  noImage?: boolean;
  noGtin?: boolean;
}

export interface ListAdminProductsResult {
  products: AdminProduct[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  /** True when the 045 columns are missing and the legacy list ran. */
  columnsMissing: boolean;
  /** True when the in-memory quality-filter path ran (F-P2-44). */
  qualityFiltered?: boolean;
  error?: string;
}

/** Valid `missing` filter values (F-P2-44). */
export const QUALITY_MISSING_FILTERS = ['specs', 'image', 'gtin', 'history'] as const;
export type QualityMissingFilter = (typeof QUALITY_MISSING_FILTERS)[number];

export interface QualityFilterInput {
  quality?: DataQualityState | null;
  missing?: QualityMissingFilter | null;
  stale?: boolean;
  noImage?: boolean;
  noGtin?: boolean;
}

/**
 * Final 100%, F-P2-44 — pure quality-filter predicate. The same
 * scorer + 5-state taxonomy the admin rows render, so a filtered
 * list can never disagree with the rows it shows. `ctx` is the
 * product's `QualityScoreContext` from `getProductQualityContexts`.
 */
export function productMatchesQualityFilters(
  product: AdminProduct,
  ctx: QualityScoreContext,
  filters: QualityFilterInput
): boolean {
  const score = computeProductQualityScore(
    {
      name: product.name,
      slug: product.slug,
      brand: product.brand,
      category: product.category,
      description: product.description,
      imageUrl: product.imageUrl,
      gtin: product.gtin,
      priceVerificationStatus: product.priceVerificationStatus,
      priceVerifiedAt: product.priceVerifiedAt,
      dataFreshness: product.dataFreshness,
      updatedAt: product.updatedAt,
    },
    ctx
  );
  if (filters.quality) {
    const state = getDataQualityState({
      priceVerificationStatus: product.priceVerificationStatus,
      priceAgeDays: score.priceAgeDays,
      merchantCount: ctx.merchantCount ?? 0,
      hasValidGtin: isValidGtin(product.gtin),
      hasPriceSource: (ctx.priceSource ?? null) !== null,
    });
    if (state.state !== filters.quality) return false;
  }
  if (filters.missing === 'specs' && (ctx.specCount ?? 0) > 0) return false;
  if (
    filters.missing === 'image' &&
    (product.imageUrl !== null || (ctx.imageCount ?? 0) > 0)
  ) {
    return false;
  }
  if (filters.missing === 'gtin' && product.gtin !== null) return false;
  if (filters.missing === 'history' && ctx.lastPriceRecordedAt !== undefined) return false;
  if (filters.noImage && (product.imageUrl !== null || (ctx.imageCount ?? 0) > 0)) {
    return false;
  }
  if (filters.noGtin && product.gtin !== null) return false;
  if (filters.stale) {
    const lastCheck =
      ctx.lastPriceRecordedAt ??
      product.priceVerifiedAt ??
      product.dataFreshness ??
      null;
    if (getFreshnessStatus(lastCheck).status !== 'stale') return false;
  }
  return true;
}

export async function listAdminProducts(
  supabase: AnySupabaseClient,
  options: ListAdminProductsOptions = {},
  opts: AdminServiceOptions
): Promise<ListAdminProductsResult> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  const page = Math.max(1, options.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, options.pageSize ?? 20));
  const offset = (page - 1) * pageSize;
  const search = (options.search ?? '').trim();
  const statusFilter =
    options.status && (PRODUCT_STATUSES as readonly string[]).includes(options.status)
      ? (options.status as ProductStatus)
      : null;
  const verificationFilter =
    options.verification &&
    ['verified', 'unverified', 'stale'].includes(options.verification)
      ? (options.verification as PriceVerificationStatus)
      : null;

  // Final 100%, F-P2-44 — quality filters are validated here
  // (unknown values are ignored, never error); the filtering
  // itself runs in-memory below, after the contexts are read.
  const QUALITY_STATES: readonly string[] = ['verified', 'partial', 'unverified', 'stale', 'missing'];
  const qualityFilter =
    options.quality && QUALITY_STATES.includes(options.quality)
      ? (options.quality as DataQualityState)
      : null;
  const missingFilter =
    options.missing &&
    (QUALITY_MISSING_FILTERS as readonly string[]).includes(options.missing)
      ? (options.missing as QualityMissingFilter)
      : null;
  const qualityFiltersActive =
    qualityFilter !== null ||
    missingFilter !== null ||
    options.stale === true ||
    options.noImage === true ||
    options.noGtin === true;

  const runQuery = async (withNewColumns: boolean) => {
    const columns: string = withNewColumns ? ADMIN_PRODUCT_COLUMNS : ADMIN_PRODUCT_COLUMNS_LEGACY;
    let query = supabase
      .from('products')
      .select(columns, { count: 'exact' })
      .is('deleted_at', null);
    if (withNewColumns && statusFilter) query = query.eq('status', statusFilter);
    if (withNewColumns && verificationFilter) {
      query = query.eq('price_verification_status', verificationFilter);
    }
    if (search) {
      // Phase 4 (security, L4): escapeLike, not strip — a literal
      // `%`, `_` or `\` in the term must stay literal, never
      // become a LIKE wildcard.
      const term = escapeLike(search);
      query = query.or(
        `name.ilike.%${term}%,description.ilike.%${term}%,brand.ilike.%${term}%,category.ilike.%${term}%`
      );
    }
    const { data, error, count } = (await query
      .order('created_at', { ascending: false })
      .range(offset, offset + pageSize - 1)) as unknown as {
      data: AdminProductRow[] | null;
      error: { code?: string; message: string } | null;
      count: number | null;
    };
    return { data, error, count };
  };

  // Final 100%, F-P2-44 — the quality-filter path cannot page in
  // the DB: the filter inputs (score, taxonomy state, freshness)
  // are computed from stored fields, not stored columns. It
  // reads the whole matching set (capped at 500, the same cap
  // the data-quality summary uses) and paginates in memory, so
  // the total is the filtered total, never a page's count.
  const runFullQuery = async (withNewColumns: boolean) => {
    const columns: string = withNewColumns ? ADMIN_PRODUCT_COLUMNS : ADMIN_PRODUCT_COLUMNS_LEGACY;
    let query = supabase
      .from('products')
      .select(columns, { count: 'exact' })
      .is('deleted_at', null);
    if (withNewColumns && statusFilter) query = query.eq('status', statusFilter);
    if (withNewColumns && verificationFilter) {
      query = query.eq('price_verification_status', verificationFilter);
    }
    if (search) {
      // Phase 4 (security, L4): escapeLike, not strip — see the
      // paged query above.
      const term = escapeLike(search);
      query = query.or(
        `name.ilike.%${term}%,description.ilike.%${term}%,brand.ilike.%${term}%,category.ilike.%${term}%`
      );
    }
    const { data, error, count } = (await query
      .order('created_at', { ascending: false })
      .limit(500)) as unknown as {
      data: AdminProductRow[] | null;
      error: { code?: string; message: string } | null;
      count: number | null;
    };
    return { data, error, count };
  };

  try {
    let columnsMissing = false;
    if (qualityFiltersActive) {
      // Re-read the full matching set and filter in memory (see
      // runFullQuery above). A 42703 here retries without the 045
      // columns, same as the paged path.
      let full = await runFullQuery(true);
      if (full.error && isUndefinedColumnError(full.error)) {
        columnsMissing = true;
        full = await runFullQuery(false);
      }
      if (full.error || !full.data) {
        logger.warn('listAdminProducts: quality-filter read failed', {
          error: full.error?.message,
        });
        return {
          products: [],
          total: 0,
          page,
          pageSize,
          totalPages: 0,
          columnsMissing,
          qualityFiltered: true,
          error: full.error?.message ?? 'Products could not be read.',
        };
      }
      const allProducts = full.data.map(mapAdminProduct);
      const { contexts } = await getProductQualityContexts(
        supabase,
        allProducts.map((p) => p.id)
      );
      const filters: QualityFilterInput = {
        quality: qualityFilter,
        missing: missingFilter,
        stale: options.stale === true,
        noImage: options.noImage === true,
        noGtin: options.noGtin === true,
      };
      const filtered = allProducts.filter((p) =>
        productMatchesQualityFilters(p, contexts.get(p.id) ?? {}, filters)
      );
      const total = filtered.length;
      return {
        products: filtered.slice(offset, offset + pageSize),
        total,
        page,
        pageSize,
        totalPages: Math.ceil(total / pageSize),
        columnsMissing,
        qualityFiltered: true,
      };
    }
    let { data, error, count } = await runQuery(true);
    if (error && isUndefinedColumnError(error)) {
      columnsMissing = true;
      ({ data, error, count } = await runQuery(false));
    }
    if (error) {
      logger.warn('listAdminProducts: query failed', { error: error.message });
      return {
        products: [],
        total: 0,
        page,
        pageSize,
        totalPages: 0,
        columnsMissing,
        error: error.message,
      };
    }
    const total = count ?? 0;
    return {
      products: (data ?? []).map(mapAdminProduct),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      columnsMissing,
    };
  } catch (err) {
    logger.error('listAdminProducts: unexpected error', { error: String(err) });
    return {
      products: [],
      total: 0,
      page,
      pageSize,
      totalPages: 0,
      columnsMissing: false,
      error: String(err),
    };
  }
}

export interface GetAdminProductResult {
  product: AdminProduct | null;
  /** True when the 045 columns are missing (legacy read ran). */
  columnsMissing: boolean;
}

export async function getAdminProductById(
  supabase: AnySupabaseClient,
  id: string,
  opts: AdminServiceOptions
): Promise<GetAdminProductResult> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  const runQuery = async (withNewColumns: boolean) => {
    const columns: string = withNewColumns ? ADMIN_PRODUCT_COLUMNS : ADMIN_PRODUCT_COLUMNS_LEGACY;
    return (await supabase
      .from('products')
      .select(columns)
      .eq('id', id)
      .is('deleted_at', null)
      .maybeSingle()) as unknown as {
      data: AdminProductRow | null;
      error: { code?: string; message: string } | null;
    };
  };
  try {
    let { data, error } = await runQuery(true);
    let columnsMissing = false;
    if (error && isUndefinedColumnError(error)) {
      columnsMissing = true;
      ({ data, error } = await runQuery(false));
    }
    if (error || !data) {
      if (error) logger.warn('getAdminProductById: query failed', { error: error.message });
      return { product: null, columnsMissing };
    }
    return { product: mapAdminProduct(data), columnsMissing };
  } catch (err) {
    logger.error('getAdminProductById: unexpected error', { error: String(err) });
    return { product: null, columnsMissing: false };
  }
}

// ---------------------------------------------------------------------------
// Update / delete
// ---------------------------------------------------------------------------

export interface AdminProductPatch {
  name?: string | null;
  description?: string | null;
  brand?: string | null;
  category?: string | null;
  image_url?: string | null;
  gtin?: string | null;
  status?: string | null;
  /**
   * FINAL 100% (F-P0-03) — the admin verification action: both
   * verification columns are patchable, so an admin can correct a
   * wrong stamp or date. See validateAdminProductPatch for the
   * rules: 'verified' requires a check date in the same edit.
   */
  price_verification_status?: string | null;
  price_verified_at?: string | null;
}

const PATCHABLE_FIELDS = ['name', 'description', 'brand', 'category', 'image_url', 'gtin', 'status', 'price_verification_status', 'price_verified_at'] as const;

/**
 * Pure validation for an admin product patch. Returns the cleaned
 * DB patch, or an error message. Rules:
 * - unknown fields are rejected (never silently stored);
 * - name must be non-empty when given; strings are length-capped;
 * - image_url must be a valid http(s) URL when given — `data:` /
 *   `javascript:` / relative URLs are rejected (audit §1 #10:
 *   image_url is rendered raw in <img> on public pages);
 * - gtin is validated with the SAME GS1 check-digit rule as the
 *   pipeline (Section 21–25, Stage C, B2 — lib/gtin.ts: lengths
 *   8/12/13/14 + check digit). A present GTIN that fails is
 *   rejected, never stored; a valid GTIN is stored digits-only
 *   (spaces/hyphens stripped). Null clears the GTIN;
 * - status must be a migration 045 value; the column itself may
 *   not exist yet, which the update reports separately.
 * - price_verification_status must be a migration 045 value
 *   (FINAL 100%, F-P0-03 — the admin verification action); and
 *   price_verified_at must be a valid ISO date, never in the
 *   future. The two columns are validated TOGETHER: setting
 *   status 'verified' REQUIRES a price_verified_at in the same
 *   edit — a verified stamp with no check date is verified
 *   forever (F-P1-01), so the API refuses to create one. Clearing
 *   the date (null) while setting 'verified' is refused the same
 *   way. Setting the date on its own (correcting the date on an
 *   already-verified row) is allowed. This is a manual
 *   attestation, not a provider fetch: the admin asserts a real
 *   check happened at the stated time, and the audit log records
 *   the edit (the route records the patched fields). No timestamp
 *   is ever backfilled here — a date the admin did not supply is
 *   never invented.
 */
export function validateAdminProductPatch(
  body: Record<string, unknown>
): { patch: AdminProductPatch; error?: undefined } | { patch: null; error: string } {
  const patch: AdminProductPatch = {};
  for (const key of Object.keys(body)) {
    if (!(PATCHABLE_FIELDS as readonly string[]).includes(key)) {
      return { patch: null, error: `Field "${key}" cannot be edited here.` };
    }
  }
  const asText = (key: string, max: number): { value: string | null; error?: string } => {
    const raw = body[key];
    if (raw === undefined) return { value: null };
    if (raw === null) return { value: null };
    if (typeof raw !== 'string') return { value: null, error: `"${key}" must be a string or null.` };
    const trimmed = raw.trim();
    if (trimmed.length > max) {
      return { value: null, error: `"${key}" must be at most ${max} characters.` };
    }
    return { value: trimmed === '' ? null : trimmed };
  };
  if (body.name !== undefined) {
    const { value, error } = asText('name', 200);
    if (error) return { patch: null, error };
    if (value === null) return { patch: null, error: '"name" must not be empty.' };
    patch.name = value;
  }
  for (const key of ['description', 'brand', 'category'] as const) {
    if (body[key] !== undefined) {
      const { value, error } = asText(key, key === 'description' ? 5000 : 200);
      if (error) return { patch: null, error };
      patch[key] = value;
    }
  }
  if (body.image_url !== undefined) {
    const { value, error } = asText('image_url', 2048);
    if (error) return { patch: null, error };
    // FINAL 100%, F-P2-27 — the FULL lib/image-url.ts validator
    // (host-dot, no embedded credentials, no whitespace), not
    // the protocol-only helper the PATCH used to use. The reason
    // is returned so the admin knows WHY the URL was rejected.
    if (value !== null) {
      const imageCheck = validateImageUrl(value);
      if (!imageCheck.valid) {
        return {
          patch: null,
          error: `"image_url" is not a valid image URL: ${imageCheck.reason ?? 'invalid URL'}.`,
        };
      }
    }
    patch.image_url = value;
  }
  if (body.gtin !== undefined) {
    const { value, error } = asText('gtin', 50);
    if (error) return { patch: null, error };
    if (value !== null) {
      const check = validateGtin(value);
      if (!check.valid) {
        return {
          patch: null,
          error: `"gtin" is not a valid GS1 GTIN: ${check.reason ?? 'invalid GTIN'}.`,
        };
      }
      patch.gtin = check.normalized;
    } else {
      patch.gtin = null;
    }
  }
  if (body.status !== undefined) {
    const raw = body.status;
    if (raw === null) {
      return { patch: null, error: '"status" must not be null.' };
    }
    if (typeof raw !== 'string' || !(PRODUCT_STATUSES as readonly string[]).includes(raw)) {
      return {
        patch: null,
        error: `"status" must be one of: ${PRODUCT_STATUSES.join(', ')}.`,
      };
    }
    patch.status = raw as ProductStatus;
  }
  // FINAL 100% (F-P0-03) — both verification columns, validated
  // together (see the function header). A 'verified' stamp
  // without a check date is refused: the date must arrive in the
  // same edit, be a parseable ISO date, and not be in the future
  // (a check cannot have happened after now). Null clears the
  // date — allowed on its own (correcting a wrong date), refused
  // when the same edit sets the status to 'verified'.
  if (body.price_verification_status !== undefined) {
    const raw = body.price_verification_status;
    if (raw === null) {
      return { patch: null, error: '"price_verification_status" must not be null.' };
    }
    if (
      typeof raw !== 'string' ||
      !(PRICE_VERIFICATION_STATUSES as readonly string[]).includes(raw)
    ) {
      return {
        patch: null,
        error: `"price_verification_status" must be one of: ${PRICE_VERIFICATION_STATUSES.join(', ')}.`,
      };
    }
    patch.price_verification_status = raw as PriceVerificationStatus;
  }
  if (body.price_verified_at !== undefined) {
    const raw = body.price_verified_at;
    if (raw === null) {
      patch.price_verified_at = null;
    } else if (typeof raw !== 'string' || raw.trim() === '') {
      return { patch: null, error: '"price_verified_at" must be an ISO date string or null.' };
    } else {
      const parsed = new Date(raw.trim()).getTime();
      if (!Number.isFinite(parsed)) {
        return { patch: null, error: '"price_verified_at" must be a valid ISO date string or null.' };
      }
      if (parsed > Date.now()) {
        return { patch: null, error: '"price_verified_at" must not be in the future.' };
      }
      patch.price_verified_at = new Date(parsed).toISOString();
    }
  }
  if (patch.price_verification_status === 'verified') {
    if (patch.price_verified_at === undefined || patch.price_verified_at === null) {
      return {
        patch: null,
        error:
          'Setting "price_verification_status" to "verified" requires "price_verified_at" (the date of the real check) in the same edit — a verified stamp with no check date is verified forever.',
      };
    }
  }
  if (Object.keys(patch).length === 0) {
    return { patch: null, error: 'No editable field was provided.' };
  }
  return { patch };
}

export interface UpdateAdminProductResult {
  product: AdminProduct | null;
  error?: string;
}

export async function updateAdminProduct(
  supabase: AnySupabaseClient,
  id: string,
  patch: AdminProductPatch,
  opts: AdminServiceOptions
): Promise<UpdateAdminProductResult> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  try {
    const dbPatch: Record<string, unknown> = { ...patch, updated_at: new Date().toISOString() };
    const { data, error } = (await supabase
      .from('products')
      .update(dbPatch)
      .eq('id', id)
      .is('deleted_at', null)
      .select(ADMIN_PRODUCT_COLUMNS)
      .maybeSingle()) as unknown as {
      data: AdminProductRow | null;
      error: { code?: string; message: string } | null;
    };
    if (error) {
      if (isUndefinedColumnError(error)) {
        // The 045 columns an admin patch can touch are `status`
        // and the two verification columns; a legacy row has none
        // of them, so the whole update fails on them. Report it
        // plainly instead of a generic 500.
        return {
          product: null,
          error:
            patch.status !== undefined ||
            patch.price_verification_status !== undefined ||
            patch.price_verified_at !== undefined
              ? 'The status / verification columns do not exist yet — migration 045 has not been applied, so status and verification cannot be changed.'
              : 'The product could not be updated (a column in this edit does not exist yet).',
        };
      }
      logger.warn('updateAdminProduct: update failed', { error: error.message });
      return { product: null, error: error.message };
    }
    if (!data) return { product: null, error: 'Product not found.' };
    return { product: mapAdminProduct(data) };
  } catch (err) {
    logger.error('updateAdminProduct: unexpected error', { error: String(err) });
    return { product: null, error: String(err) };
  }
}

export interface DeleteAdminProductResult {
  ok: boolean;
  error?: string;
}

/** Soft delete: sets deleted_at. Never hard-deletes a catalog row.
 *
 * Phase 2 (orphan prevention, 2026-11-24): the soft-delete cascade
 * lives here, in the service layer — no ON DELETE policy can fix
 * soft-delete, because the FK never fires on a `deleted_at` update.
 * The product's `merchant_products` rows are soft-deleted in the
 * same operation with the SAME `deleted_at` timestamp, so a listing
 * of a soft-deleted product is excluded from every product-keyed
 * reader (they all filter `.is('deleted_at', null)`) at the same
 * instant the product disappears. The cascade is idempotent: a
 * re-delete of an already soft-deleted product re-runs the listing
 * cascade instead of reporting "not found", so a partially failed
 * first attempt can be retried. If the listing update itself
 * fails, the failure is LOUD (ok:false) — the product row is
 * already soft-deleted at that point, and the error message says
 * so and tells the admin to re-delete to retry the cascade.
 */
export async function deleteAdminProduct(
  supabase: AnySupabaseClient,
  id: string,
  opts: AdminServiceOptions
): Promise<DeleteAdminProductResult> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  try {
    const nowIso = new Date().toISOString();
    const { data: existing, error: lookupError } = (await supabase
      .from('products')
      .select('id, deleted_at')
      .eq('id', id)
      .maybeSingle()) as unknown as {
      data: { id: string; deleted_at?: string | null } | null;
      error: { code?: string; message: string } | null;
    };
    if (lookupError) {
      logger.warn('deleteAdminProduct: lookup failed', { error: lookupError.message });
      return { ok: false, error: lookupError.message };
    }
    if (!existing) return { ok: false, error: 'Product not found.' };
    if (!existing.deleted_at) {
      // Bare update (no .select()): the pre-check above already
      // proved the row exists and is live. A concurrent delete
      // racing between the check and this update leaves the row
      // soft-deleted either way, so the matched-row count is not
      // needed — only the error matters.
      const { error } = (await supabase
        .from('products')
        .update({ deleted_at: nowIso })
        .eq('id', id)
        .is('deleted_at', null)) as unknown as {
        error: { code?: string; message: string } | null;
      };
      if (error) {
        logger.warn('deleteAdminProduct: delete failed', { error: error.message });
        return { ok: false, error: error.message };
      }
    }
    const { error: listingsError } = (await supabase
      .from('merchant_products')
      .update({ deleted_at: nowIso })
      .eq('product_id', id)
      .is('deleted_at', null)) as unknown as {
      error: { code?: string; message: string } | null;
    };
    if (listingsError) {
      logger.error('deleteAdminProduct: listing cascade failed', {
        error: listingsError.message,
        productId: id,
      });
      return {
        ok: false,
        error: `Product soft-deleted, but its merchant listings could not be soft-deleted: ${listingsError.message}. Re-delete to retry the listing cascade.`,
      };
    }
    return { ok: true };
  } catch (err) {
    logger.error('deleteAdminProduct: unexpected error', { error: String(err) });
    return { ok: false, error: String(err) };
  }
}

// ---------------------------------------------------------------------------
// Admin spec verify / correct (Section 21–25, Stage C — B1 + K12)
// ---------------------------------------------------------------------------

export interface AdminSpecView {
  /** The product's stored specs, with per-spec attribution. */
  specs: StoredProductSpec[];
  /** Canonical spec keys for the product's category (empty = no template). */
  templateKeys: string[];
  /** True when the 058 attribution columns are missing (legacy read ran). */
  attributionMissing: boolean;
  error?: string;
}

/**
 * Read a product's specs for the admin verify/correct UI: stored
 * rows with attribution + the category's template keys, so the UI
 * can show recorded values next to the keys that are still
 * unknown (never pre-filled — an unknown spec stays unknown
 * until an admin records a real value against its source).
 */
export async function listProductSpecsForAdmin(
  supabase: AnySupabaseClient,
  productId: string,
  category: string | null | undefined,
  opts: AdminServiceOptions
): Promise<AdminSpecView> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  const { specs, attributionMissing, error } = await listProductSpecsWithAttribution(
    supabase,
    productId
  );
  return {
    specs,
    templateKeys: specKeysForCategory(category),
    attributionMissing,
    ...(error ? { error } : {}),
  };
}

export interface SpecCorrectionInput {
  entries: SpecEntryInput[];
  /** Keys to remove entirely (a spec the admin confirms is wrong / not applicable). */
  deleteKeys?: string[];
  /** Where the corrected values came from, e.g. 'manual-intake' or a manufacturer name. */
  source?: string | null;
}

export interface ValidateSpecCorrectionResult {
  /** Cleaned entries + delete keys, or null when invalid. */
  correction: { entries: SpecEntryInput[]; deleteKeys: string[]; source: string | null } | null;
  error?: string;
}

/**
 * Pure validation for an admin spec correction. Rules:
 * - entries must be an array (max 50) of { key, value, unit? }
 *   with non-empty string keys/values; deleteKeys an array of
 *   non-empty strings (max 50); at least one of the two must be
 *   non-empty — an empty correction corrects nothing;
 * - every entry is validated against the category's spec template
 *   (unknown key / empty value / disallowed unit → error, and
 *   nothing is written);
 * - source, when given, must be a non-empty string (free text —
 *   a future source must not need a migration to be named).
 * Nothing is invented: a value the admin did not supply is never
 * filled in, and a key with no template cannot be validated.
 */
export function validateSpecCorrection(
  category: string | null | undefined,
  body: Record<string, unknown>
): ValidateSpecCorrectionResult {
  const rawEntries = body.entries;
  const rawDeleteKeys = body.deleteKeys;
  const entries: SpecEntryInput[] = [];
  if (rawEntries !== undefined) {
    if (!Array.isArray(rawEntries)) {
      return { correction: null, error: '"entries" must be an array.' };
    }
    if (rawEntries.length > 50) {
      return { correction: null, error: '"entries" must contain at most 50 specs.' };
    }
    for (const entry of rawEntries as Array<Record<string, unknown>>) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { correction: null, error: 'Each spec entry must be an object.' };
      }
      const key = typeof entry.key === 'string' ? entry.key.trim().toLowerCase() : '';
      const value = typeof entry.value === 'string' ? entry.value.trim() : '';
      const unit =
        typeof entry.unit === 'string' && entry.unit.trim() !== '' ? entry.unit.trim() : undefined;
      if (key === '' || value === '') {
        return { correction: null, error: 'Each spec entry needs a non-empty "key" and "value".' };
      }
      entries.push({ key, value, ...(unit ? { unit } : {}) });
    }
  }
  const deleteKeys: string[] = [];
  if (rawDeleteKeys !== undefined) {
    if (!Array.isArray(rawDeleteKeys)) {
      return { correction: null, error: '"deleteKeys" must be an array.' };
    }
    if (rawDeleteKeys.length > 50) {
      return { correction: null, error: '"deleteKeys" must contain at most 50 keys.' };
    }
    for (const key of rawDeleteKeys as unknown[]) {
      if (typeof key !== 'string' || key.trim() === '') {
        return { correction: null, error: 'Each deleted key must be a non-empty string.' };
      }
      deleteKeys.push(key.trim().toLowerCase());
    }
  }
  if (entries.length === 0 && deleteKeys.length === 0) {
    return { correction: null, error: 'Provide "entries" to correct and/or "deleteKeys" to remove.' };
  }
  let source: string | null = null;
  if (body.source !== undefined && body.source !== null) {
    if (typeof body.source !== 'string' || body.source.trim() === '') {
      return { correction: null, error: '"source" must be a non-empty string when provided.' };
    }
    source = body.source.trim();
  }
  if (entries.length > 0) {
    const validation = validateSpecEntries(category, entries);
    if (!validation.valid) {
      return { correction: null, error: validation.errors.join('; ') };
    }
    return { correction: { entries: validation.validEntries, deleteKeys, source } };
  }
  return { correction: { entries, deleteKeys, source } };
}

export interface CorrectProductSpecsResult {
  specs: StoredProductSpec[];
  replacedKeys: string[];
  removedKeys: string[];
  /** True when rows landed without attribution (058 unapplied). */
  attributionMissing: boolean;
  error?: string;
}

/**
 * Apply an admin spec correction: replace the stored rows for
 * the corrected keys, remove the deleted keys, then re-read the
 * product's specs. A validation failure writes nothing. The
 * correction is attributed to the given source with
 * `verifiedBy` = the admin's id (passed by the route); a named
 * source stamps `verified_at`, an 'unknown' source never does
 * (see services/product-attributes.ts). Never throws.
 */
export async function correctProductSpecsForAdmin(
  supabase: AnySupabaseClient,
  productId: string,
  category: string | null | undefined,
  correction: { entries: SpecEntryInput[]; deleteKeys: string[]; source: string | null },
  verifiedBy: string | null,
  opts: AdminServiceOptions
): Promise<CorrectProductSpecsResult> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  let replacedKeys: string[] = [];
  let attributionMissing = false;
  if (correction.entries.length > 0) {
    const replaced = await replaceProductSpecs(supabase, {
      productId,
      category,
      entries: correction.entries,
      attribution: {
        source: correction.source ?? 'manual-intake',
        verifiedBy: verifiedBy ?? 'system',
      },
    });
    if (replaced.errors.length > 0) {
      return {
        specs: [],
        replacedKeys: [],
        removedKeys: [],
        attributionMissing: false,
        error: replaced.errors.join('; '),
      };
    }
    replacedKeys = replaced.replacedKeys;
    attributionMissing = replaced.attributionMissing;
  }
  let removedKeys: string[] = [];
  if (correction.deleteKeys.length > 0) {
    const removed = await deleteProductSpecs(supabase, productId, correction.deleteKeys);
    if (removed.error) {
      return {
        specs: [],
        replacedKeys,
        removedKeys: [],
        attributionMissing,
        error: removed.error,
      };
    }
    removedKeys = removed.removedKeys;
  }
  const { specs, attributionMissing: readMissing, error } = await listProductSpecsWithAttribution(
    supabase,
    productId
  );
  if (error) {
    return {
      specs: [],
      replacedKeys,
      removedKeys,
      attributionMissing: attributionMissing || readMissing,
      error,
    };
  }
  return {
    specs,
    replacedKeys,
    removedKeys,
    attributionMissing: attributionMissing || readMissing,
  };
}

// ---------------------------------------------------------------------------
// Quality-score context for a set of products
// ---------------------------------------------------------------------------

/**
 * Read the context `computeProductQualityScore` needs for a set of
 * product ids: spec counts, merchant counts (cheapest listing's
 * source), and the newest price_history point. Any read that fails
 * yields an empty context for that dimension — the scorer then
 * counts it as missing, never as present.
 */
export interface ProductQualityContextsResult {
  contexts: Map<string, QualityScoreContext>;
  /**
   * Section 21–25, Stage H (H-P2-4) — true when the 045
   * `merchant_products.price_source` column does not exist yet.
   * The merchant read retries without it (counts stay right), but
   * the attribution dimension cannot count a recorded price
   * source, so per-product scores may understate — callers must
   * say so next to the score instead of showing a bare number.
   */
  merchantSourceMissing: boolean;
}

export async function getProductQualityContexts(
  supabase: AnySupabaseClient,
  productIds: string[]
): Promise<ProductQualityContextsResult> {
  const contexts = new Map<string, QualityScoreContext>();
  for (const id of productIds) contexts.set(id, {});
  if (productIds.length === 0) return { contexts, merchantSourceMissing: false };
  let merchantSourceMissing = false;

  try {
    const { data: attrs } = await supabase
      .from('product_attributes')
      .select('product_id')
      .in('product_id', productIds)
      .limit(5000);
    for (const row of (attrs ?? []) as Array<{ product_id: string }>) {
      const ctx = contexts.get(row.product_id);
      if (ctx) ctx.specCount = (ctx.specCount ?? 0) + 1;
    }
  } catch {
    // Missing context scores 0 in its dimension — never a throw.
  }

  try {
    const { data: images } = await supabase
      .from('product_images')
      .select('product_id')
      .in('product_id', productIds)
      .limit(5000);
    for (const row of (images ?? []) as Array<{ product_id: string }>) {
      const ctx = contexts.get(row.product_id);
      if (ctx) ctx.imageCount = (ctx.imageCount ?? 0) + 1;
    }
  } catch {
    // As above.
  }

  // Section 21–25, Stage H (H-P2-4) — staged 42703 retry, the
  // same defect as services/admin-data-quality.ts: selecting
  // `price_source` (migration 045) with no fallback errored the
  // whole merchant read when 045 was unapplied, and the catch
  // below silently zeroed the merchant dimension (25/100 instead
  // of 35/100). Retry without the column — counts stay right —
  // and report merchantSourceMissing so the page can say the
  // score may understate.
  try {
    type MerchantContextRow = {
      product_id: string;
      in_stock: boolean;
      price_source?: string | null;
      /** A recorded SKU proves the row is a real listing, not a search URL (F-P1-06). */
      merchant_sku?: string | null;
    };
    const runMerchantQuery = async (withSource: boolean) => {
      const columns = withSource
        ? 'product_id, price, in_stock, price_source, merchant_sku'
        : 'product_id, price, in_stock, merchant_sku';
      return (await supabase
        .from('merchant_products')
        .select(columns)
        .in('product_id', productIds)
        .is('deleted_at', null)
        .order('price', { ascending: true })
        .limit(5000)) as unknown as {
        data: MerchantContextRow[] | null;
        error: { code?: string; message: string } | null;
      };
    };
    let { data: merchants, error: merchantError } = await runMerchantQuery(true);
    if (merchantError && isUndefinedColumnError(merchantError)) {
      merchantSourceMissing = true;
      ({ data: merchants, error: merchantError } = await runMerchantQuery(false));
    }
    for (const row of (merchantError ? [] : (merchants ?? [])) as MerchantContextRow[]) {
      const ctx = contexts.get(row.product_id);
      if (!ctx) continue;
      ctx.merchantCount = (ctx.merchantCount ?? 0) + 1;
      if (row.in_stock === true) ctx.inStockMerchantCount = (ctx.inStockMerchantCount ?? 0) + 1;
      // FINAL 100% (F-P1-06) — a recorded merchant SKU proves the
      // row is a real listing. The seeded catalog has rows with
      // NULL SKUs and search URLs; those rows exist but prove
      // nothing, so the flag stays unset unless a SKU is seen.
      if (typeof row.merchant_sku === 'string' && row.merchant_sku.trim() !== '') {
        ctx.hasRealMerchantListing = true;
      }
      // Rows arrive cheapest first, so the first row's source is
      // the cheapest listing's source.
      if (ctx.priceSource === undefined) ctx.priceSource = row.price_source ?? null;
    }
  } catch {
    // Missing context scores 0 in its dimension — never a throw.
  }

  try {
    const { data: history } = await supabase
      .from('price_history')
      .select('product_id, recorded_at')
      .in('product_id', productIds)
      .order('recorded_at', { ascending: false })
      .limit(1000);
    for (const row of (history ?? []) as Array<{ product_id: string; recorded_at: string }>) {
      const ctx = contexts.get(row.product_id);
      if (ctx && ctx.lastPriceRecordedAt === undefined) {
        ctx.lastPriceRecordedAt = row.recorded_at;
      }
    }
  } catch {
    // As above.
  }

  return { contexts, merchantSourceMissing };
}

// ---------------------------------------------------------------------------
// Review views (§12 #70)
// ---------------------------------------------------------------------------

export interface DuplicateCandidateProduct {
  id: string;
  name: string;
  slug: string;
  brand: string | null;
  gtin: string | null;
}

export interface DuplicateCandidate {
  productA: DuplicateCandidateProduct;
  productB: DuplicateCandidateProduct;
  matchedBy: 'gtin' | 'name-brand' | 'name-brand-fuzzy';
  detail: string;
}

export interface ListDuplicateCandidatesResult {
  candidates: DuplicateCandidate[];
  /** Which implementation produced the list (see header). */
  source: 'deduplication-service' | 'fallback-scan';
  error?: string;
}

function normalizeNameBrand(name: string, brand: string | null): string {
  return `${name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}|${(brand ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()}`;
}

function normalizeGtin(gtin: string | null): string | null {
  if (!gtin) return null;
  const digits = gtin.replace(/[\s-]/g, '');
  return digits === '' ? null : digits;
}

/**
 * Map the pipeline sweep's return shape onto the review shape.
 * The sweep returns `{ productId, duplicateOfProductId, matchedBy,
 * reasons }` pairs over the product list it was given; the review
 * view needs full rows for both sides, so both ids are looked up
 * in the list that was swept. A pair whose side is missing from
 * that list is dropped (never rendered half-empty). Returns null
 * when the value is not a sweep-shaped array at all, so the
 * caller falls back to the in-service scan.
 */
function mapSweepCandidates(
  value: unknown,
  rowsById: Map<string, DuplicateCandidateProduct>
): DuplicateCandidate[] | null {
  if (!Array.isArray(value)) return null;
  const out: DuplicateCandidate[] = [];
  for (const item of value as Array<Record<string, unknown>>) {
    const sweep = item as unknown as SweepCandidate | null;
    if (
      !sweep ||
      typeof sweep.productId !== 'string' ||
      typeof sweep.duplicateOfProductId !== 'string' ||
      !Array.isArray(sweep.reasons)
    ) {
      return null;
    }
    const productB = rowsById.get(sweep.productId);
    const productA = rowsById.get(sweep.duplicateOfProductId);
    if (!productA || !productB) continue;
    const matchedBy =
      sweep.matchedBy === 'gtin' || sweep.matchedBy === 'name-brand' || sweep.matchedBy === 'name-brand-fuzzy'
        ? sweep.matchedBy
        : 'name-brand';
    out.push({
      productA,
      productB,
      matchedBy,
      detail: sweep.reasons.join('; '),
    });
  }
  return out;
}

/** The in-service fallback scan (exact GTIN / exact normalized
 *  name+brand only — no fuzzy leg). Exported for tests: it is the
 *  backstop when the pipeline helper cannot run. */
export async function scanDuplicateCandidates(
  supabase: AnySupabaseClient,
  limit: number
): Promise<DuplicateCandidate[]> {
  const { data, error } = await supabase
    .from('products')
    .select('id, name, slug, brand, gtin')
    .is('deleted_at', null)
    .limit(500);
  if (error || !data) {
    if (error) logger.warn('scanDuplicateCandidates: query failed', { error: error.message });
    return [];
  }
  const rows = data as DuplicateCandidateProduct[];
  const candidates: DuplicateCandidate[] = [];
  const seen = new Set<string>();

  const byGtin = new Map<string, DuplicateCandidateProduct>();
  for (const row of rows) {
    const gtin = normalizeGtin(row.gtin);
    if (!gtin) continue;
    const existing = byGtin.get(gtin);
    if (existing) {
      const key = [existing.id, row.id].sort().join('|');
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push({
          productA: existing,
          productB: row,
          matchedBy: 'gtin',
          detail: `Same GTIN ${gtin} on two products.`,
        });
      }
    } else {
      byGtin.set(gtin, row);
    }
  }

  const byNameBrand = new Map<string, DuplicateCandidateProduct>();
  for (const row of rows) {
    const key = normalizeNameBrand(row.name, row.brand);
    const existing = byNameBrand.get(key);
    if (existing && existing.id !== row.id) {
      const pairKey = [existing.id, row.id].sort().join('|');
      if (!seen.has(pairKey)) {
        seen.add(pairKey);
        candidates.push({
          productA: existing,
          productB: row,
          matchedBy: 'name-brand',
          detail: `Same normalized name and brand ("${row.name}" / ${row.brand ?? 'no brand'}).`,
        });
      }
    } else if (!existing) {
      byNameBrand.set(key, row);
    }
  }

  return candidates.slice(0, limit);
}

export async function listDuplicateCandidates(
  supabase: AnySupabaseClient,
  limit = 50,
  opts: AdminServiceOptions
): Promise<ListDuplicateCandidatesResult> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  // Prefer the pipeline helper (services/pipeline/deduplication.ts
  // §12 #9): it is a PURE sweep over a product list — call it with
  // the rows, never with the client. The dynamic import is
  // deliberate: if the module ever fails to load, the scan below
  // is the fallback instead of a failed review page. Any failure
  // in this branch (read, import, call, mapping) falls through to
  // that scan; only a successfully mapped sweep reports
  // 'deduplication-service'.
  try {
    const { data, error } = await supabase
      .from('products')
      .select('id, name, slug, brand, gtin')
      .is('deleted_at', null)
      .limit(500);
    if (!error && data) {
      const rows = data as DuplicateCandidateProduct[];
      const rowsById = new Map(rows.map((r) => [r.id, r]));
      const mod = (await import('./pipeline/deduplication')) as unknown as {
        findDuplicateCandidates?: unknown;
      };
      if (typeof mod.findDuplicateCandidates === 'function') {
        const out = (mod.findDuplicateCandidates as (products: DuplicateSweepProduct[]) => unknown)(
          rows
        );
        const mapped = mapSweepCandidates(out, rowsById);
        if (mapped) {
          return { candidates: mapped.slice(0, limit), source: 'deduplication-service' };
        }
      }
    } else if (error) {
      logger.warn('listDuplicateCandidates: products read failed, falling back to scan', {
        error: error.message,
      });
    }
  } catch {
    // Helper absent or unusable — the scan below is the fallback.
  }
  try {
    const candidates = await scanDuplicateCandidates(supabase, limit);
    return { candidates, source: 'fallback-scan' };
  } catch (err) {
    logger.error('listDuplicateCandidates: unexpected error', { error: String(err) });
    return { candidates: [], source: 'fallback-scan', error: String(err) };
  }
}

export interface MissingSpecsProduct {
  id: string;
  name: string;
  slug: string;
  brand: string | null;
  category: string | null;
}

export interface ListMissingSpecsResult {
  products: MissingSpecsProduct[];
  checked: number;
  error?: string;
}

/** Products with zero stored product_attributes rows. */
export async function listProductsMissingSpecs(
  supabase: AnySupabaseClient,
  limit = 50,
  opts: AdminServiceOptions
): Promise<ListMissingSpecsResult> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  try {
    const { data: products, error: productsError } = await supabase
      .from('products')
      .select('id, name, slug, brand, category')
      .is('deleted_at', null)
      .limit(500);
    if (productsError || !products) {
      return {
        products: [],
        checked: 0,
        error: productsError?.message ?? 'Products could not be read.',
      };
    }
    const { data: attrs } = await supabase
      .from('product_attributes')
      .select('product_id')
      .limit(5000);
    const withSpecs = new Set(
      ((attrs ?? []) as Array<{ product_id: string }>).map((r) => r.product_id)
    );
    const missing = (products as MissingSpecsProduct[]).filter((p) => !withSpecs.has(p.id));
    return { products: missing.slice(0, limit), checked: products.length };
  } catch (err) {
    return { products: [], checked: 0, error: String(err) };
  }
}

export interface ProductImageStatus {
  productId: string;
  name: string;
  slug: string;
  imageUrl: string | null;
  imageUrlValid: boolean;
  imageCount: number;
  status: 'ok' | 'missing-image' | 'invalid-image-url' | 'broken-image';
  /** HEAD-check verdict (null when reachability was not checked). */
  reachable: boolean | null;
  /** When the reachability check ran (null when not checked). */
  checkedAt: string | null;
}

export interface ListProductImageStatusResult {
  rows: ProductImageStatus[];
  checked: number;
  /** True when a reachability HEAD check ran on this call. */
  reachabilityChecked: boolean;
  error?: string;
}

export interface ListProductImageStatusOptions {
  /**
   * FINAL 100%, F-P2-29 — when true, HEAD-check every valid
   * image_url (5s timeout each, best-effort). OFF by default:
   * the review page never blocks on a slow merchant CDN unless
   * the admin explicitly asks (?check=live). A failed HEAD
   * check reports 'broken-image', never an error.
   */
  checkReachability?: boolean;
  /** Inject a fetch implementation (tests). */
  fetchFn?: typeof fetch;
}

/** Per-product image status: valid image_url + gallery rows. */
export async function listProductImageStatus(
  supabase: AnySupabaseClient,
  limit = 50,
  options: ListProductImageStatusOptions = {},
  opts: AdminServiceOptions
): Promise<ListProductImageStatusResult> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  try {
    const { data: products, error: productsError } = await supabase
      .from('products')
      .select('id, name, slug, image_url')
      .is('deleted_at', null)
      .limit(500);
    if (productsError || !products) {
      return {
        rows: [],
        checked: 0,
        reachabilityChecked: false,
        error: productsError?.message ?? 'Products could not be read.',
      };
    }
    const { data: images } = await supabase
      .from('product_images')
      .select('product_id')
      .limit(5000);
    const counts = new Map<string, number>();
    for (const row of (images ?? []) as Array<{ product_id: string }>) {
      counts.set(row.product_id, (counts.get(row.product_id) ?? 0) + 1);
    }
    const rows: ProductImageStatus[] = [];
    for (const p of products as Array<{
      id: string;
      name: string;
      slug: string;
      image_url: string | null;
    }>) {
      // FINAL 100%, F-P2-27 — the image review uses the same
      // full validator as intake/PATCH now (host-dot, no embedded
      // credentials, no whitespace), not the protocol-only helper.
      const valid = p.image_url ? validateImageUrl(p.image_url).valid : false;
      let reachable: boolean | null = null;
      let checkedAt: string | null = null;
      let status: ProductImageStatus['status'] = !p.image_url
        ? 'missing-image'
        : valid
          ? 'ok'
          : 'invalid-image-url';
      if (options.checkReachability && p.image_url && valid) {
        const access = await checkImageAccessible(p.image_url, options.fetchFn ?? fetch);
        reachable = access.reachable;
        checkedAt = new Date().toISOString();
        if (!access.reachable) status = 'broken-image';
      }
      rows.push({
        productId: p.id,
        name: p.name,
        slug: p.slug,
        imageUrl: p.image_url,
        imageUrlValid: valid,
        imageCount: counts.get(p.id) ?? 0,
        status,
        reachable,
        checkedAt,
      });
    }
    return {
      rows: rows.slice(0, limit),
      checked: products.length,
      reachabilityChecked: options.checkReachability === true,
    };
  } catch (err) {
    return { rows: [], checked: 0, reachabilityChecked: false, error: String(err) };
  }
}

// ---------------------------------------------------------------------------
// FINAL 100%, F-P1-09 / F-P2-32 — spec completeness + template gaps
// ---------------------------------------------------------------------------

export interface ProductSpecCompletenessRow {
  productId: string;
  name: string;
  slug: string;
  category: string | null;
  hasTemplate: boolean;
  requiredKeys: string[];
  missingKeys: string[];
  unknownKeys: string[];
  complete: boolean;
  coverage: number;
}

export interface ListSpecCompletenessResult {
  rows: ProductSpecCompletenessRow[];
  checked: number;
  error?: string;
}

/**
 * Per-product spec completeness: which required template keys
 * are missing, and which stored keys the template does not know.
 * Missing keys are FLAGGED here (admin + product surfaces read
 * this), never silently dropped — a product with 0 of 7 keys is
 * reported as 0/7, not as "complete".
 */
export async function listSpecCompleteness(
  supabase: AnySupabaseClient,
  limit = 50,
  opts: AdminServiceOptions
): Promise<ListSpecCompletenessResult> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  try {
    const { data: products, error: productsError } = await supabase
      .from('products')
      .select('id, name, slug, category')
      .is('deleted_at', null)
      .limit(500);
    if (productsError || !products) {
      return {
        rows: [],
        checked: 0,
        error: productsError?.message ?? 'Products could not be read.',
      };
    }
    const { data: attrs } = await supabase
      .from('product_attributes')
      .select('product_id, key')
      .limit(5000);
    const keysByProduct = new Map<string, string[]>();
    for (const row of (attrs ?? []) as Array<{ product_id: string; key: string }>) {
      const list = keysByProduct.get(row.product_id) ?? [];
      list.push(row.key);
      keysByProduct.set(row.product_id, list);
    }
    const rows: ProductSpecCompletenessRow[] = (
      products as Array<{ id: string; name: string; slug: string; category: string | null }>
    ).map((p) => {
      const assessment = assessSpecCompleteness(p.category, keysByProduct.get(p.id) ?? []);
      return {
        productId: p.id,
        name: p.name,
        slug: p.slug,
        category: p.category,
        hasTemplate: assessment.hasTemplate,
        requiredKeys: assessment.requiredKeys,
        missingKeys: assessment.missingKeys,
        unknownKeys: assessment.unknownKeys,
        complete: assessment.complete,
        coverage: assessment.coverage,
      };
    });
    return { rows: rows.slice(0, limit), checked: products.length };
  } catch (err) {
    return { rows: [], checked: 0, error: String(err) };
  }
}

export interface CategoriesWithoutTemplatesResult {
  /** Distinct live category words with no spec template. */
  categories: string[];
  checked: number;
  error?: string;
}

/**
 * FINAL 100%, F-P2-32 — the admin UX list of categories that
 * lack a spec template. Unknown-category specs cannot be
 * validated by design (honest), but until now no surface listed
 * WHICH categories those are. This is that list, read from the
 * live distinct product categories.
 */
export async function listCategoriesMissingSpecTemplates(
  supabase: AnySupabaseClient,
  opts: AdminServiceOptions
): Promise<CategoriesWithoutTemplatesResult> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  try {
    const { data: products, error } = await supabase
      .from('products')
      .select('category')
      .is('deleted_at', null)
      .limit(5000);
    if (error || !products) {
      return {
        categories: [],
        checked: 0,
        error: error?.message ?? 'Products could not be read.',
      };
    }
    const categories = listCategoriesWithoutSpecTemplates(
      (products as Array<{ category: string | null }>).map((p) => p.category)
    );
    return { categories, checked: products.length };
  } catch (err) {
    return { categories: [], checked: 0, error: String(err) };
  }
}

export interface AdminPriceHistoryRow {
  id: string;
  productId: string;
  retailerId: string;
  retailerSlug: string | null;
  price: number;
  currency: string | null;
  availability: string | null;
  recordedAt: string;
  /**
   * FINAL 100% (F-P1-15 / F-P1-30) — per-row provenance, read
   * when the 057 columns (source / observed_at /
   * suspicious_change) and the Final-100% columns (verified /
   * currency_assumed) exist; null when the row predates them.
   * `verified` is true only for a row written from a validated
   * provider response; `currencyAssumed` is true only when the
   * row's USD was assumed from a NULL currency_id, never observed.
   */
  source?: string | null;
  observedAt?: string | null;
  suspicious?: boolean | null;
  verified?: boolean | null;
  currencyAssumed?: boolean | null;
}

export interface GetAdminProductPriceHistoryResult {
  rows: AdminPriceHistoryRow[];
  error?: string;
}

/** Newest price_history rows for one product, with retailer slugs. */
export async function getAdminProductPriceHistory(
  supabase: AnySupabaseClient,
  productId: string,
  limit = 50,
  opts: AdminServiceOptions
): Promise<GetAdminProductPriceHistoryResult> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  try {
    // FINAL 100% (F-P1-15 / F-P1-30) — staged 42703 retry, the
    // same pattern as the product reads: try the provenance /
    // verification columns first, fall back to the migration-002
    // columns when the table predates them, so the read never
    // fails over an unapplied migration.
    const runQuery = async (withProvenance: boolean) => {
      const columns = withProvenance
        ? 'id, product_id, retailer_id, price, currency, availability, recorded_at, source, observed_at, suspicious_change, verified, currency_assumed'
        : 'id, product_id, retailer_id, price, currency, availability, recorded_at';
      return (await supabase
        .from('price_history')
        .select(columns)
        .eq('product_id', productId)
        .order('recorded_at', { ascending: false })
        .limit(limit)) as unknown as {
        data: Array<Record<string, unknown>> | null;
        error: { code?: string; message: string } | null;
      };
    };
    let { data, error } = await runQuery(true);
    if (error && isUndefinedColumnError(error)) {
      ({ data, error } = await runQuery(false));
    }
    if (error || !data) {
      return { rows: [], error: error?.message ?? 'Price history could not be read.' };
    }
    const { data: retailers } = await supabase.from('retailers').select('id, slug');
    const slugById = new Map(
      ((retailers ?? []) as Array<{ id: string; slug: string }>).map((r) => [r.id, r.slug])
    );
    return {
      rows: (data as Array<Record<string, unknown>>).map((r) => ({
        id: String(r.id),
        productId: String(r.product_id),
        retailerId: String(r.retailer_id),
        retailerSlug: slugById.get(String(r.retailer_id)) ?? null,
        price: Number(r.price),
        currency: (r.currency as string | null) ?? null,
        availability: (r.availability as string | null) ?? null,
        recordedAt: String(r.recorded_at),
        source: (r.source as string | null) ?? null,
        observedAt: (r.observed_at as string | null) ?? null,
        suspicious: typeof r.suspicious_change === 'boolean' ? r.suspicious_change : null,
        verified: typeof r.verified === 'boolean' ? r.verified : null,
        currencyAssumed: typeof r.currency_assumed === 'boolean' ? r.currency_assumed : null,
      })),
    };
  } catch (err) {
    return { rows: [], error: String(err) };
  }
}

export interface ProductPriceHistorySummary {
  productId: string;
  name: string;
  slug: string;
  pointCount: number;
  latestRecordedAt: string | null;
}

export interface ListProductsPriceHistorySummaryResult {
  rows: ProductPriceHistorySummary[];
  error?: string;
}

/** One row per product: how many price_history points it has and
 *  when the newest was recorded. Products with no history show
 *  pointCount 0 and latestRecordedAt null — that IS the finding
 *  (no history), never an omitted row. */
export async function listProductsPriceHistorySummary(
  supabase: AnySupabaseClient,
  limit = 50,
  opts: AdminServiceOptions
): Promise<ListProductsPriceHistorySummaryResult> {
  // Task 12 (F6/H-6): re-verify the admin before touching any table.
  await assertAdminServiceAccess(supabase, opts.adminUserId);
  try {
    const { data: products, error: productsError } = await supabase
      .from('products')
      .select('id, name, slug')
      .is('deleted_at', null)
      .limit(500);
    if (productsError || !products) {
      return { rows: [], error: productsError?.message ?? 'Products could not be read.' };
    }
    const { data: history } = await supabase
      .from('price_history')
      .select('product_id, recorded_at')
      .order('recorded_at', { ascending: false })
      .limit(1000);
    const byProduct = new Map<string, { count: number; latest: string | null }>();
    for (const row of (history ?? []) as Array<{ product_id: string; recorded_at: string }>) {
      const entry = byProduct.get(row.product_id) ?? { count: 0, latest: null };
      entry.count += 1;
      if (entry.latest === null) entry.latest = row.recorded_at;
      byProduct.set(row.product_id, entry);
    }
    const rows: ProductPriceHistorySummary[] = (
      products as Array<{ id: string; name: string; slug: string }>
    )
      .map((p) => ({
        productId: p.id,
        name: p.name,
        slug: p.slug,
        pointCount: byProduct.get(p.id)?.count ?? 0,
        latestRecordedAt: byProduct.get(p.id)?.latest ?? null,
      }))
      .sort((a, b) => {
        if (a.latestRecordedAt === null && b.latestRecordedAt === null) return 0;
        if (a.latestRecordedAt === null) return 1;
        if (b.latestRecordedAt === null) return -1;
        return b.latestRecordedAt.localeCompare(a.latestRecordedAt);
      });
    return { rows: rows.slice(0, limit) };
  } catch (err) {
    return { rows: [], error: String(err) };
  }
}
