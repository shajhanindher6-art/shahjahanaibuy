/**
 * Section 9 — Catalog intake API (admin only).
 * POST /api/v1/admin/intake
 *
 * Two actions, one route:
 *  - preview: parse + validate a CSV (multipart file upload `file`, or
 *    JSON `{ csv }`). Returns the per-row review (valid / error /
 *    duplicate / near-duplicate). INSERTS NOTHING.
 *  - approve: JSON `{ rows, includeRowNumbers }` — the raw rows from a
 *    preview plus the CSV line numbers of near-duplicate rows the admin
 *    explicitly chose to include. Re-validates everything against the
 *    live catalog, then inserts only the valid rows (products +
 *    merchant_products) and records the batch in admin_audit_logs with
 *    `source: 'manual-intake'`. Section 15, P3-2: the eBay preview
 *    flow reuses this approve step and passes
 *    `source: 'ebay-browse-api'` instead — the audit log then
 *    records the eBay origin (plus per-row ebay_item_id, itemWebUrl
 *    and fetched_at from the preview), and the inserted products
 *    get `data_freshness` stamped at the PREVIEW fetch time
 *    (Sections 21–25, Stage D, R2 — the approve call carries
 *    `fetchedAt` from the preview response; stamping approve-time
 *    used to claim a check that happened at preview) so the "Live
 *    eBay asking price, checked <timestamp>" label is grounded.
 *    When no preview time is carried, no freshness stamp is
 *    written at all. The
 *    default stays 'manual-intake'; any other source value is
 *    rejected.
 *
 * Prices entered here are MANUAL prices — typed in by an admin, never
 * fetched live and never presented as live prices. `products` /
 * `merchant_products` have no `source` column in the schema (none is
 * invented); provenance lives in the audit-log details JSONB.
 *
 * Section 17, Stage C items 14–15 (migration 045, unapplied):
 * approve inserts each product as `status: 'pending'` with its
 * price-verification stamp (manual → 'unverified'; eBay Browse →
 * 'verified' with verified_at = the preview fetch time, or null
 * when the preview time was not carried) and flips it to
 * 'published' only after the merchant listing is in — a row is
 * never public because it was merely inserted. The public query
 * path (services/products.ts) lists published rows only. Until
 * migration 045 is applied, the inserts retry without the new
 * columns (Postgres 42703) and the row is public as before —
 * the approve never 500s over an unapplied migration.
 *
 * Admin-only (migration 017: catalog writes are admin-only at the RLS
 * level too). Writes go through the service-role client after
 * requireAdmin; the session client is never used for writes.
 */

import type { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/config/logger';
import {
  apiSuccess,
  badRequest,
  internalError,
  serviceUnavailable,
  validationError,
} from '@/lib/api/responses';
import {
  logApiRequest,
  requireAdmin,
  rateLimitResponse,
  getClientIp,
} from '@/lib/api/middleware';
import { checkCsrfOrigin } from '@/lib/api/csrf';
import { validateBody } from '@/lib/api/validation';
import { z } from 'zod';
import { logApiError } from '@/lib/api/error-logging';
import { invalidateProductCaches } from '@/lib/cache';
import {
  INTAKE_SOURCE,
  parseIntakeCsv,
  reviewIntakeRows,
  annotateLinkLiveness,
  planIntakeInsert,
  intakeNameBrandKey,
  normalizeIntakeKey,
  normalizeGtin,
  type IntakeCatalogContext,
  type IntakeRowInput,
  type IntakeReviewedRow,
} from '@/services/catalog-intake';
import { EBAY_INTAKE_SOURCE } from '@/services/ebay-intake';
import {
  buildRejectionRecords,
  recordIngestionRejection,
} from '@/services/ingestion-rejections';
import { normalizeBrand, normalizeModel } from '@/lib/model-normalization';
import { markProductVerified } from '@/services/price-verification';
import {
  claimPreviewBindingConsumed,
  getProcessPreviewConsumptionStore,
  isPreviewTokenConsumedInAuditLog,
  resolveBoundIntakeVerification,
} from '@/services/intake-preview-binding';
import { checkProductIdentity } from '@/services/identity-guard';
import { assertProductExists } from '@/services/merchant-integrity';
import { isFullyVerified } from '@/lib/verification/fully-verified';
import { recordAdminAction } from '@/services/admin';
import {
  resolveIntakeAvailability,
} from '@/services/intake-evidence';
import { recordIntakePriceHistory } from '@/services/intake-price-history';
import { writeProductSpecs } from '@/services/product-attributes';
import { insertProductImagesWithVerification } from '@/services/product-images';
import { processImagesDetailed } from '@/services/pipeline/image-processing';
import { upsertProductVariants } from '@/services/pipeline/variants';

export const dynamic = 'force-dynamic';

const MAX_CSV_BYTES = 2 * 1024 * 1024; // 2 MB — intake files are small by design
const MAX_ROWS = 1000;

/**
 * Section 18, Phase 2, item 10 (audit §1 #13) — intake JSON body
 * validated with the shared `validateBody` helper (Zod). Only the
 * envelope is validated here: `action` must be preview/approve,
 * `source` (when present) one of the two known sources, `csv` a
 * string within the size cap, `includeRowNumbers` an array of
 * numbers, and `rows` an array of row objects. The rows themselves
 * are deliberately NOT strictly typed: the approve step re-validates
 * each raw row against the live catalog and reports per-row errors
 * (`reviewIntakeRows`) — a malformed row must be a review error,
 * not a whole-batch 400. The multipart preview path has no JSON
 * body and is untouched.
 */
const intakeRowSchema = z.record(z.string(), z.unknown());
const intakeJsonBodySchema = z.object({
  action: z.enum(['preview', 'approve']),
  csv: z.string().max(MAX_CSV_BYTES).optional(),
  source: z.enum([INTAKE_SOURCE, EBAY_INTAKE_SOURCE]).optional(),
  rows: z.array(intakeRowSchema).max(MAX_ROWS).optional(),
  includeRowNumbers: z.array(z.number()).optional(),
  // Sections 21–25, Stage D (R2) — the preview fetch time for
  // eBay batches (the eBay preview response's `fetchedAt`).
  // The approve stamp must be the time the price was actually
  // checked, not the approve time.
  fetchedAt: z.string().optional(),
  // Phase 5, WS1 (C1) — the server-issued, HMAC-signed preview
  // token binding the exact reviewed rows + check time + source
  // (app/api/v1/admin/ebay/preview, review phase). Approve
  // verifies it before any row may become verified; a token that
  // fails verification rejects the batch. Absent for CSV/manual
  // batches (never verified) and for eBay batches when the
  // signing secret is unset (fail-closed interim: unverified).
  previewToken: z.string().max(4096).optional(),
});

/**
 * Loads the live catalog context used for validation: existing product
 * slugs + name/brand keys, merchants by normalized slug/name, and
 * currencies by code. Read-only. Exported for the eBay preview route
 * (Section 15, P3-2), which validates eBay listings against the same
 * live catalog instead of duplicating the loader.
 */
export async function loadCatalogContext(
  service: SupabaseClient,
): Promise<IntakeCatalogContext> {
  const [productsRes, merchantsRes, currenciesRes, modelsRes] = await Promise.all([
    service.from('products').select('slug, name, brand, gtin').limit(5000),
    service.from('merchants').select('id, slug, name'),
    service.from('currencies').select('id, code'),
    // FINAL 100% (F-P1-45/F-P1-46): the model leg's catalog data.
    // A separate best-effort read: the model_number column exists
    // only after migration 055 is applied, and a 42703 here must
    // never fail the whole context load — the model maps simply
    // stay empty and the model leg is skipped honestly.
    service
      .from('products')
      .select('slug, brand, model_number')
      .limit(5000)
      .then(
        (res) => res,
        () => ({ data: null, error: { message: 'model-number read failed' } })
      ),
  ]);

  const existingSlugs = new Set<string>();
  const existingNameBrands = new Map<string, string>();
  // Section 20, #9: normalized GTIN -> slug, for the same-GTIN /
  // different-slug leg in reviewIntakeRows.
  const existingGtins = new Map<string, string>();
  for (const p of (productsRes.data ?? []) as Array<{
    slug: string;
    name: string | null;
    brand: string | null;
    gtin: string | null;
  }>) {
    existingSlugs.add(p.slug.toLowerCase());
    if (p.name && p.brand) {
      existingNameBrands.set(intakeNameBrandKey(p.name, p.brand), p.slug);
    }
    if (p.gtin) {
      const key = normalizeGtin(p.gtin);
      if (key && !existingGtins.has(key)) existingGtins.set(key, p.slug);
    }
  }

  // FINAL 100% (F-P1-45/F-P1-46): normalized model + brand ->
  // slug, and slug -> normalized model. Built from the
  // best-effort models read above; empty when 055 is unapplied.
  const existingModels = new Map<string, string>();
  const existingModelsBySlug = new Map<string, string | null>();
  for (const p of (((modelsRes as { data?: unknown } | undefined)?.data) ?? []) as Array<{
    slug: string;
    brand: string | null;
    model_number: string | null;
  }>) {
    const normalizedModel = normalizeModel(p.model_number ?? null);
    existingModelsBySlug.set(p.slug.toLowerCase(), normalizedModel);
    const brandKey = normalizeBrand(p.brand ?? null);
    if (normalizedModel && brandKey) {
      const key = `${normalizedModel}|${brandKey}`;
      if (!existingModels.has(key)) existingModels.set(key, p.slug);
    }
  }

  const knownMerchants = new Map<string, string>();
  // Phase 5, WS1 (C1) — merchant id -> canonical slug, for the
  // listing-URL-host and SKU-format checks in reviewIntakeRows.
  const merchantSlugsById = new Map<string, string>();
  for (const m of (merchantsRes.data ?? []) as Array<{
    id: string;
    slug: string;
    name: string;
  }>) {
    knownMerchants.set(normalizeIntakeKey(m.slug), m.id);
    knownMerchants.set(normalizeIntakeKey(m.name), m.id);
    merchantSlugsById.set(m.id, m.slug);
  }

  const knownCurrencies = new Map<string, string>();
  for (const c of (currenciesRes.data ?? []) as Array<{ id: string; code: string }>) {
    knownCurrencies.set(c.code.trim().toUpperCase(), c.id);
  }

  return { existingSlugs, existingNameBrands, existingGtins, existingModels, existingModelsBySlug, knownMerchants, merchantSlugsById, knownCurrencies };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Section 17, Stage C items 14–15 — Postgres 42703
 * ("column does not exist"): migration 045 unapplied. Callers
 * retry the write without the new columns instead of failing
 * the approve.
 */
function isUndefinedColumnError(error: { code?: string } | null | undefined): boolean {
  return error?.code === '42703';
}

export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  logApiRequest(request, { endpoint: 'admin.intake' });
  const limited = await rateLimitResponse(
    `admin.intake:${getClientIp(request)}`,
    30,
  );
  if (limited) return limited;

  // Section 18, Phase 2, item 8 — CSRF Origin check (cookie-authed
  // mutation; absent Origin fails open for non-browser clients).
  const csrf = checkCsrfOrigin(request);
  if (csrf) return csrf;

  const auth = await requireAdmin(request);
  if ('error' in auth) return auth.error;

  const service = createSupabaseServiceClient();
  if (!service) {
    return internalError('Catalog intake unavailable: service client not configured');
  }

  const contentType = request.headers.get('content-type') ?? '';
  let action: string | undefined;
  let csv: string | undefined;
  let rows: IntakeRowInput[] | undefined;
  let includeRowNumbers: number[] = [];
  // Section 15, P3-2: optional provenance source for the approve
  // step. Defaults to 'manual-intake'; the eBay preview flow
  // passes 'ebay-browse-api'. Any other value is rejected below.
  let source: string = INTAKE_SOURCE;
  // Sections 21–25, Stage D (R2): the preview fetch time, when
  // the caller carried it (eBay batches only).
  let fetchedAt: string | undefined;
  // Phase 5, WS1 (C1): the signed preview token, when the caller
  // carried it (eBay batches only — issued by the eBay preview
  // route's review phase).
  let previewToken: string | undefined;

  try {
    if (contentType.includes('multipart/form-data')) {
      const form = await request.formData();
      action = 'preview';
      const file = form.get('file');
      if (!(file instanceof File)) {
        return badRequest('Upload a CSV file in the "file" field');
      }
      if (file.size > MAX_CSV_BYTES) {
        return badRequest('CSV file is too large (max 2 MB)');
      }
      csv = await file.text();
    } else {
      const body: unknown = await request.json().catch(() => null);
      if (!isRecord(body)) {
        return badRequest('Expected a JSON body with an "action" field');
      }
      // Section 18, Phase 2, item 10 — Zod envelope validation.
      // Per-row validation still happens in reviewIntakeRows
      // below; this only rejects a malformed envelope (bad
      // action/source, non-array rows) with a 400.
      const validation = validateBody(intakeJsonBodySchema, body);
      if (!validation.success) {
        const firstError = Object.values(validation.errors).flat()[0];
        return badRequest(firstError ?? 'Invalid request body');
      }
      action = validation.data.action;
      if (typeof validation.data.csv === 'string') csv = validation.data.csv;
      if (validation.data.source) {
        source = validation.data.source;
      }
      if (typeof validation.data.fetchedAt === 'string') {
        fetchedAt = validation.data.fetchedAt;
      }
      if (typeof validation.data.previewToken === 'string') {
        previewToken = validation.data.previewToken;
      }
      if (validation.data.rows) {
        rows = validation.data.rows as unknown as IntakeRowInput[];
      }
      if (validation.data.includeRowNumbers) {
        includeRowNumbers = validation.data.includeRowNumbers.filter(
          (n): n is number => typeof n === 'number',
        );
      }
    }
  } catch (err) {
    // Section 18, Phase 0: previously silent — log + Sentry-capture.
    logApiError(err, {
      request,
      route: 'admin.intake',
      status: 400,
      startedAt,
      context: { stage: 'parse-body' },
    });
    return badRequest('Could not read the request body');
  }

  // ---- Preview: parse + validate, insert nothing. ----
  if (action === 'preview') {
    if (!csv || !csv.trim()) {
      return badRequest('No CSV content provided');
    }
    if (csv.length > MAX_CSV_BYTES) {
      return badRequest('CSV content is too large (max 2 MB)');
    }

    const { rows: parsedRows, headerErrors } = parseIntakeCsv(csv);
    if (parsedRows.length === 0) {
      return validationError('No data rows found in the CSV', {
        headerErrors,
        source: INTAKE_SOURCE,
      });
    }
    if (parsedRows.length > MAX_ROWS) {
      return badRequest(`Too many rows (${parsedRows.length}); max ${MAX_ROWS} per upload`);
    }

    let context: IntakeCatalogContext;
    try {
      context = await loadCatalogContext(service);
    } catch (err) {
      // Section 18, Phase 0: previously silent — log + Sentry-capture.
      logApiError(err, {
        request,
        route: 'admin.intake',
        status: 500,
        startedAt,
        context: { stage: 'load-catalog-context', action: 'preview' },
      });
      return internalError('Failed to load catalog data for validation');
    }

    const rawReview = reviewIntakeRows(parsedRows, context);
    // Cycle 3 (M-57) — liveness probe on the preview's listing
    // URLs (HEAD, 3s per row, best-effort): a dead link is
    // flagged per-row before approval, an unprovable link reads
    // 'unverified'. The probe never fails the preview — on any
    // annotation error the un-annotated review is returned.
    let review = rawReview;
    try {
      review = await annotateLinkLiveness(rawReview, { timeoutMs: 3000 });
    } catch (err) {
      logger.warn('admin.intake: link-liveness probe failed, returning un-annotated review', {
        error: String(err),
      });
    }
    return apiSuccess({
      source: INTAKE_SOURCE,
      priceNote:
        'Prices in this file are manual prices entered by an admin. They are NOT live prices and must be shown as manually-entered prices.',
      headerErrors,
      review,
      rows: parsedRows,
    });
  }

  // ---- Approve: re-validate, then insert only valid rows. ----
  if (action === 'approve') {
    if (!rows || rows.length === 0) {
      return badRequest('Approve requires the "rows" from a preview');
    }
    if (rows.length > MAX_ROWS) {
      return badRequest(`Too many rows (${rows.length}); max ${MAX_ROWS} per batch`);
    }

    let context: IntakeCatalogContext;
    try {
      context = await loadCatalogContext(service);
    } catch (err) {
      // Section 18, Phase 0: previously silent — log + Sentry-capture.
      logApiError(err, {
        request,
        route: 'admin.intake',
        status: 500,
        startedAt,
        context: { stage: 'load-catalog-context', action: 'approve' },
      });
      return internalError('Failed to load catalog data for validation');
    }

    // Never trust the client's review: re-validate raw rows server-side.
    const review = reviewIntakeRows(rows, context);
    // Final 100%, F-P2-45 — persist the rows this approve
    // rejects, so /admin/ingestion-failures can list them. The
    // preview branch does NOT persist: a preview is not a commit,
    // and recording rejections for a file the admin never submits
    // would invent a rejection trail. The approve re-validates
    // server-side, so these are the rows actually rejected at the
    // commit point. Best-effort: a store failure (migration 048
    // unapplied) never fails the batch; the response says so.
    const rejectionSource = source === EBAY_INTAKE_SOURCE ? 'ebay-intake' : 'csv-intake';
    const rejectionRecords = buildRejectionRecords(review, rows, rejectionSource);
    let rejectionsRecorded = 0;
    let rejectionsStore: string | null = null;
    for (const record of rejectionRecords) {
      const outcome = await recordIngestionRejection(service, record);
      rejectionsStore = outcome;
      if (outcome === 'inserted') rejectionsRecorded += 1;
    }
    const includeSet = new Set(includeRowNumbers);
    const toInsert = review.rows.map((r) => ({
      ...r,
      include: includeSet.has(r.rowNumber) ? true : r.include,
    }));
    const plans = planIntakeInsert(toInsert);

    const inserted: string[] = [];
    // Section 18, item 33 — product ids parallel to `inserted`,
    // for cache invalidation below (slug alone cannot build the
    // price-history / merchant-listing cache keys).
    const insertedIds: string[] = [];
    const skipped: Array<{ row: number; reason: string }> = [];
    // FINAL 100% — per-row warnings when a product inserted but
    // its specs / gallery / variants did not land (never fail the
    // batch over them; the admin sees them in the response).
    const warnings: Array<{ row: number; reason: string }> = [];
    // Section 17, Stage C items 14–15: true when any row in this
    // batch fell back to the pre-045 columns (migration unapplied)
    // — recorded in the audit log and the response so the admin
    // can see the batch went in legacy mode.
    let legacyMode = false;
    // Section 20, #6: true when any row in this batch carried a
    // model number that could not be stored because migration
    // 055 is unapplied — surfaced in the response so the admin
    // knows to re-enter it after applying 055.
    let modelNumberUnsupported = false;
    // Sections 21–25, Stage D (R2): the check timestamp for
    // eBay rows is the PREVIEW fetch time — the "Live eBay asking
    // price, checked <timestamp>" label reads data_freshness, so
    // it must be the time the price was actually checked, not
    // the approve time. When the caller did not carry the preview
    // time, the stamp is omitted entirely (verified_at null):
    // stamping approve-time would claim a check that happened
    // at approve time, when the check happened at preview.
    // Manual-intake rows never stamp: their prices were typed in,
    // never checked.
    // Phase 5, WS1 (C1): the check time now comes ONLY from the
    // server-signed preview token (resolveBoundIntakeVerification
    // below) — the client's `fetchedAt` string is never trusted
    // on its own. A batch with no verifiable binding has
    // checkedAt null and inserts UNVERIFIED; a batch whose
    // presented token fails verification is rejected before
    // anything is inserted.
    const bindingDecision = await resolveBoundIntakeVerification({
      source,
      previewToken: previewToken ?? null,
      rows,
      fetchedAt: fetchedAt ?? null,
      isConsumed: async (jti) => {
        const store = getProcessPreviewConsumptionStore();
        if (store.isConsumed(jti)) return true;
        return isPreviewTokenConsumedInAuditLog(service, jti);
      },
    });
    if (bindingDecision.verdict === 'reject') {
      return badRequest(
        `Approve rejected — preview binding failed: ${bindingDecision.reason}`
      );
    }
    // Phase 5.5, Task D (C1) — reserve the token with the ATOMIC
    // database claim (the authority for single-use), before the
    // insert loop: a second approve carrying the same token must
    // fail even if this batch inserts nothing. A burned token
    // costs one fresh preview (one eBay call), never a verified
    // stamp. Fail CLOSED — a missing table (42P01), a missing
    // row, a database error, or a lost race NEVER falls back to
    // memory-only security: the approve is rejected and nothing
    // is inserted. 'already-consumed' / 'binding-not-recorded' →
    // 400; 'bindings-table-missing' / 'claim-unavailable' → 503.
    // Dependency order: secret → bindings DDL → this wiring →
    // approve test → migration 045 (gates the visible outcome).
    // The in-process store below is belt-and-braces only: it
    // records the burn so THIS instance refuses the token even
    // before the next read — it never decides alone.
    if (bindingDecision.verdict === 'eligible' && bindingDecision.tokenId) {
      const claim = await claimPreviewBindingConsumed(service, bindingDecision.tokenId);
      if (!claim.claimed) {
        // The response verdict carries the claim outcome as
        // `rejected-<reason>`, matching the `rejected-<reason>`
        // naming from resolveBoundIntakeVerification. (No audit
        // row is written for a rejected claim — same as a
        // verify-reject today, which also returns before the
        // audit step; the rejection reason is in the message.)
        let claimStatus = 'rejected-claim-unavailable';
        let claimDetail = 'the binding claim is unavailable (database error)';
        if (claim.reason === 'already-consumed') {
          claimStatus = 'rejected-already-consumed';
          claimDetail = 'the token was already spent';
        } else if (claim.reason === 'binding-not-recorded') {
          claimStatus = 'rejected-binding-not-recorded';
          claimDetail = 'no binding was recorded for this token';
        } else if (claim.reason === 'bindings-table-missing') {
          claimStatus = 'rejected-bindings-table-missing';
          claimDetail =
            'the preview-bindings table is missing (owner step: apply the bindings DDL)';
        }
        const message =
          `Approve rejected — preview binding claim failed (${claimStatus}): ` +
          `${claimDetail} — nothing inserted`;
        if (
          claim.reason === 'already-consumed' ||
          claim.reason === 'binding-not-recorded'
        ) {
          return badRequest(message);
        }
        return serviceUnavailable(message);
      }
      getProcessPreviewConsumptionStore().markConsumed(bindingDecision.tokenId);
    }
    const checkedAt = bindingDecision.checkedAt;
    // Provenance actually proven: only an eligible binding proves
    // the eBay origin. A downgraded eBay batch records
    // 'manual-intake' on the rows + price history — the eBay
    // channel stays in the audit log as the CLAIMED source, with
    // the binding reason attached, never as a proven fact.
    const provenPriceSource =
      bindingDecision.verdict === 'eligible'
        ? (source as typeof INTAKE_SOURCE | typeof EBAY_INTAKE_SOURCE)
        : INTAKE_SOURCE;
    // FINAL 100% (W3, F-P1-35): currency code per id, for the
    // price-history row the approve now records. Best-effort: a
    // failed lookup falls back to 'USD' for the history row only.
    const currencyCodeById = new Map<string, string>();
    try {
      const { data: currencyRows } = await service.from('currencies').select('id, code');
      for (const c of (currencyRows ?? []) as Array<{ id: string; code: string }>) {
        currencyCodeById.set(c.id, c.code.trim().toUpperCase());
      }
    } catch {
      // Currencies unreadable — history rows fall back to USD.
    }
    // FINAL 100% (W3, F-P1-35): history points recorded per
    // approved row (best-effort, never fails the approve) and
    // rows skipped with their reason, for the response/audit log.
    let priceHistoryRecorded = 0;
    const priceHistorySkipped: Array<{ row: number; reason: string }> = [];
    // Phase 5, WS1 (C1) — per-product gate outcome (slug ->
    // {verified, reason}), for the response verdict below. A row
    // is verified ONLY when markProductVerified updated it after
    // the 9-point gate passed on the live rows.
    const gateOutcomes = new Map<string, { verified: boolean; reason: string }>();

    for (const plan of plans) {
      // Phase 3 (G8) — live identity guard. `reviewIntakeRows`
      // above validates against a snapshot loaded before any
      // insert, so two rows in THIS batch with the same identity
      // (or a row racing a concurrent approve) both pass review.
      // The fail-closed pipeline matcher runs per row, live, and
      // holds duplicates and matcher failures instead of inserting
      // a second row for the same product. Held rows land in
      // `skipped[]` with the reason — the batch itself continues.
      const identity = await checkProductIdentity(service, {
        name: plan.product.name,
        slug: plan.product.slug,
        brand: plan.product.brand,
        gtin: plan.product.gtin ?? null,
        modelNumber: plan.product.model_number ?? null,
      });
      if (!identity.ok) {
        skipped.push({ row: plan.rowNumber, reason: identity.reason });
        continue;
      }

      // Phase 5, WS1 (C1) — rows are born UNVERIFIED. The old
      // code stamped 'verified' here directly, from the
      // client-carried check time, without ever calling the
      // 9-point gate. Only markProductVerified (after the
      // listing insert, below) may confer 'verified', and only
      // for an eligible preview binding. The price source is the
      // PROVEN source: a downgraded eBay batch records
      // 'manual-intake', never an unproven eBay claim.
      const verification = {
        priceVerificationStatus: 'unverified' as const,
        priceSource: provenPriceSource,
        priceVerifiedAt: null as string | null,
      };
      const productBase = {
        name: plan.product.name,
        slug: plan.product.slug,
        brand: plan.product.brand,
        category: plan.product.category,
        ...(plan.product.description
          ? { description: plan.product.description }
          : {}),
        ...(plan.product.image_url ? { image_url: plan.product.image_url } : {}),
        ...(plan.product.gtin ? { gtin: plan.product.gtin } : {}),
        // Section 20, #6: model number, stored only when
        // migration 055 is applied (see the staged 42703
        // fallback below — the batch never fails over it).
        ...(plan.product.model_number
          ? { model_number: plan.product.model_number }
          : {}),
        ...(source === EBAY_INTAKE_SOURCE && checkedAt
          ? { data_freshness: checkedAt }
          : {}),
      };
      // Same row without the model number — the middle fallback
      // step (055 unapplied, 045 applied).
      const { model_number: _droppedModelNumber, ...productBaseNoModel } = productBase;
      void _droppedModelNumber;
      const productWithStatus = {
        ...productBase,
        status: 'pending',
        price_verification_status: verification.priceVerificationStatus,
        price_verified_at: verification.priceVerifiedAt,
      };
      const productWithStatusNoModel = {
        ...productBaseNoModel,
        status: 'pending',
        price_verification_status: verification.priceVerificationStatus,
        price_verified_at: verification.priceVerifiedAt,
      };
      let productRes = await service
        .from('products')
        .insert(productWithStatus)
        .select('id')
        .single();
      let legacyColumns = false;
      // Section 20, #6 — staged 42703 fallback. The first insert
      // can fail for TWO missing columns (045's status columns
      // or 055's model_number), and a single retry cannot tell
      // which: (1) retry without model_number — succeeds when
      // only 055 is unapplied, and the batch records
      // modelNumberUnsupported so the admin knows the value was
      // not stored; (2) retry with neither — succeeds when 045
      // is unapplied too (legacy mode, as before). The batch
      // never fails over an unapplied migration.
      if (productRes.error && isUndefinedColumnError(productRes.error) && plan.product.model_number) {
        modelNumberUnsupported = true;
        productRes = await service
          .from('products')
          .insert(productWithStatusNoModel)
          .select('id')
          .single();
      }
      if (productRes.error && isUndefinedColumnError(productRes.error)) {
        legacyColumns = true;
        legacyMode = true;
        if (plan.product.model_number) modelNumberUnsupported = true;
        productRes = await service
          .from('products')
          .insert(productBaseNoModel)
          .select('id')
          .single();
      }
      const { data: product, error: productError } = productRes;

      if (productError || !product) {
        skipped.push({
          row: plan.rowNumber,
          reason:
            productError?.code === '23505'
              ? `Slug "${plan.product.slug}" already exists`
              : (productError?.message ?? 'Product insert failed'),
        });
        continue;
      }

      const productId = (product as { id: string }).id;
      // Phase 4 (security, M8) — post-insert re-guard. The live
      // guard above ran BEFORE the insert, so a twin inserted by
      // a concurrent approve (or an earlier row of this batch)
      // between the guard and this insert is invisible to it — and
      // there is no UNIQUE(gtin) index to catch it (owner-gated
      // migration candidate, see OWNER_ACTION_CHECKLIST.md). Re-run
      // the guard excluding the new row: a twin now flags the row
      // in `skipped[]` for manual review. The row is NOT
      // auto-deleted — a fuzzy match could be a false positive,
      // and the admin decides which row is canonical. It stays
      // PENDING (never flipped to published below), so it cannot
      // go public as a duplicate; in legacy mode (045 unapplied)
      // it is visible and the skipped note is the flag.
      const reGuard = await checkProductIdentity(service, {
        name: plan.product.name,
        slug: plan.product.slug,
        brand: plan.product.brand,
        gtin: plan.product.gtin ?? null,
        modelNumber: plan.product.model_number ?? null,
      }, { excludeProductId: productId });
      if (!reGuard.ok) {
        skipped.push({
          row: plan.rowNumber,
          reason: `Identity race — a twin appeared after the insert: ${reGuard.reason}`,
        });
        continue;
      }
      // Phase 2 (orphan prevention, 2026-11-24): product-existence
      // re-check before the listing write, mirroring the attach
      // route's "Unknown product" validation. The product row was
      // inserted by this request, so a missing row here means it
      // vanished concurrently (or was removed out-of-band) between
      // the insert and this write — with the live product FK
      // missing, the listing insert would otherwise succeed and
      // strand a dangling row. Loud failure: the row is skipped
      // with an explicit reason AND an admin_audit_logs row
      // (action catalog_intake_orphan_rejected), so the rejection
      // is visible in the batch audit trail instead of silent.
      // The product row itself is left alone — it is still
      // PENDING, never published without its listing (the publish
      // flip below runs only after the listing exists), so the
      // admin can re-approve the batch to retry.
      const productCheck = await assertProductExists(service, productId);
      if (!productCheck.exists) {
        const orphanReason =
          `Product "${plan.product.slug}" vanished before its listing could be written — no listing created, re-approve to retry` +
          (productCheck.error ? ` (product lookup failed: ${productCheck.error})` : '');
        await recordAdminAction(
          service,
          auth.userId,
          'catalog_intake_orphan_rejected',
          'products',
          productId,
          { slug: plan.product.slug, source, reason: orphanReason },
          getClientIp(request)
        );
        skipped.push({ row: plan.rowNumber, reason: orphanReason });
        continue;
      }
      // FINAL 100% (W3, F-P1-13): availability is recorded only
      // when the source supplied it. Neither the CSV nor the eBay
      // preview carries availability, so intake listings are
      // 'unknown' — the old hardcoded 'in_stock' asserted stock
      // nobody observed. `in_stock` stays true: the boolean is
      // NOT NULL (it cannot express "unknown") and the price
      // lookup filters on it, so false would hide the listing;
      // `availability` is the source of truth (see
      // services/intake-evidence.ts).
      const mpBase = {
        product_id: productId,
        merchant_id: plan.merchantProduct.merchantId,
        price: plan.merchantProduct.price,
        currency_id: plan.merchantProduct.currencyId,
        availability: resolveIntakeAvailability(),
        in_stock: true,
        ...(plan.merchantProduct.merchantSku
          ? { merchant_sku: plan.merchantProduct.merchantSku }
          : {}),
        // Phase 5, WS1 (C1) — the validated listing URL, and the
        // fetch time the gate reads as the observation time
        // (last_synced_at, never updated_at). last_synced_at is
        // set ONLY for an eligible binding: a downgraded row has
        // no proven fetch, so the gate's current-price leg must
        // refuse it if it is ever assessed later. Both columns
        // exist since migration 005, so they ride the base insert
        // (and its 42703 fallback) safely.
        ...(plan.merchantProduct.url ? { url: plan.merchantProduct.url } : {}),
        ...(bindingDecision.verdict === 'eligible' && checkedAt
          ? { last_synced_at: checkedAt }
          : {}),
      };
      let mpRes = await service.from('merchant_products').insert({
        ...mpBase,
        price_verification_status: verification.priceVerificationStatus,
        price_source: verification.priceSource,
        price_verified_at: verification.priceVerifiedAt,
      });
      if (mpRes.error && isUndefinedColumnError(mpRes.error)) {
        mpRes = await service.from('merchant_products').insert(mpBase);
      }
      const { error: mpError } = mpRes;

      if (mpError) {
        // Phase 4 (security, M4): the merchant-listing insert
        // failed but the product row was already inserted — delete
        // it, mirroring the publish-failure cleanup below. Without
        // this the orphan product stays public in legacy mode (no
        // status column) with no price and no listing, and a
        // re-approve would hit the slug unique violation.
        await service.from('products').delete().eq('id', productId);
        skipped.push({
          row: plan.rowNumber,
          reason: `Merchant listing failed for "${plan.product.slug}" — product row removed, re-approve to retry: ${mpError.message}`,
        });
        continue;
      }

      // Phase 5, WS1 (C1) — the 9-point gate at the approve
      // boundary, on the LIVE rows just written. The rows were
      // inserted UNVERIFIED; only a passing gate confers
      // 'verified', on BOTH the products rollup and the listing
      // row (markProductVerified stamps both). A refusal leaves
      // both rows UNVERIFIED — the product is still published
      // (manual-intake semantics), just never shown as verified.
      // The outcome is recorded per product for the response
      // verdict below. In legacy mode (045 unapplied) the gate
      // reports columnsMissing and the row stays as inserted.
      let gateOutcome: { verified: boolean; reason: string } = {
        verified: false,
        reason:
          bindingDecision.verdict === 'eligible'
            ? 'gate-not-run'
            : 'not-eligible-for-verification',
      };
      if (bindingDecision.verdict === 'eligible' && checkedAt && !legacyColumns) {
        const gate = await markProductVerified(service, productId, {
          source: 'ebay-browse-api',
          verifiedAt: checkedAt,
        });
        if (gate.updated) {
          gateOutcome = { verified: true, reason: 'gate-passed' };
        } else if (gate.columnsMissing) {
          gateOutcome = { verified: false, reason: 'legacy-columns-missing' };
        } else {
          gateOutcome = { verified: false, reason: gate.error ?? 'gate-refused' };
        }
      }
      gateOutcomes.set(plan.product.slug, gateOutcome);

      // Publish flip: pending → published, only now that the
      // listing exists. Skipped entirely in legacy mode (no status
      // column — the row is already public as before). If the flip
      // itself fails, the just-inserted row is removed so a
      // half-published orphan can never sit invisible and
      // un-approvable (a re-approve would hit the slug unique
      // violation); the admin re-approves the batch to retry.
      if (!legacyColumns) {
        const { error: publishError } = await service
          .from('products')
          .update({ status: 'published' })
          .eq('id', productId);
        if (publishError) {
          await service.from('products').delete().eq('id', productId);
          skipped.push({
            row: plan.rowNumber,
            reason: `Publish failed for "${plan.product.slug}" — row removed, re-approve to retry: ${publishError.message}`,
          });
          continue;
        }
      }

      // FINAL 100%, F-P1-22 / F-P2-34 / F-P2-09 — the approve
      // step now writes what the CSV carried beyond the product
      // row: validated specs (writeProductSpecs, attributed to
      // this batch's source), gallery rows for every gallery URL
      // (the product_images path was unreachable from intake
      // before — image_url alone never created a gallery row),
      // and variants. Each is best-effort: a failure is a
      // warning in the response, never a failed batch — the
      // product and its merchant listing are already in.
      if (plan.specs && plan.specs.length > 0) {
        const specWrite = await writeProductSpecs(service, {
          productId,
          category: plan.product.category,
          entries: plan.specs,
          attribution: { source, verifiedBy: auth.userId },
        });
        if (specWrite.errors.length > 0) {
          warnings.push({
            row: plan.rowNumber,
            reason: `Specs were not stored for "${plan.product.slug}": ${specWrite.errors.join('; ')}`,
          });
        }
      }
      if (plan.galleryUrls && plan.galleryUrls.length > 0) {
        const detailed = await processImagesDetailed(plan.galleryUrls);
        const gallery = await insertProductImagesWithVerification(service, productId, {
          images: detailed,
          productName: plan.product.name,
        });
        if (gallery.error) {
          warnings.push({
            row: plan.rowNumber,
            reason: `Gallery images were not stored for "${plan.product.slug}": ${gallery.error}`,
          });
        }
      }
      if (plan.variants && plan.variants.length > 0) {
        const variantWrite = await upsertProductVariants(service, productId, plan.variants);
        if (variantWrite.errors.length > 0) {
          warnings.push({
            row: plan.rowNumber,
            reason: `Variants were not stored for "${plan.product.slug}": ${variantWrite.errors.join('; ')}`,
          });
        }
      }

      inserted.push(plan.product.slug);
      insertedIds.push(productId);

      // FINAL 100% (W3, F-P1-35): the approved price becomes a
      // price_history observation with source attribution
      // ('manual-intake' or 'ebay-browse-api'). Best-effort: a
      // skipped/failed history write never fails the approve —
      // it is counted here and in the audit log instead.
      try {
        const historyResult = await recordIntakePriceHistory(service, {
          productId,
          merchantId: plan.merchantProduct.merchantId,
          price: plan.merchantProduct.price,
          currencyCode:
            currencyCodeById.get(plan.merchantProduct.currencyId) ?? 'USD',
          // Phase 5, WS1 (C1): the PROVEN source — a downgraded
          // eBay batch records 'manual-intake', never an unproven
          // eBay claim.
          source: provenPriceSource,
          observedAt: checkedAt,
        });
        if (historyResult.recorded) {
          priceHistoryRecorded += 1;
        } else {
          priceHistorySkipped.push({
            row: plan.rowNumber,
            reason: historyResult.reason ?? 'insert-failed',
          });
        }
      } catch {
        priceHistorySkipped.push({ row: plan.rowNumber, reason: 'insert-failed' });
      }
    }

    // Section 18, item 33 — invalidate the product/price cache
    // keys for every approved product on THIS instance, so the new
    // product is visible immediately instead of serving a stale
    // (or absent) cached copy for up to 5 minutes. Other Vercel
    // instances keep their own copies until TTL expiry — the
    // per-instance staleness window is documented on
    // invalidateProductCaches (lib/cache/index.ts). Invalidation is
    // best-effort and never fails the approve.
    for (let i = 0; i < inserted.length; i++) {
      try {
        invalidateProductCaches(insertedIds[i], inserted[i]);
      } catch {
        // A cache failure must never fail an approved batch.
      }
    }

    // FINAL 100% (W1, F-P1-06) — the publishing gate's VERDICT.
    // Publishing today requires almost nothing (a listing
    // existing is the bar), and this does not change that: every
    // inserted row is published below exactly as before. What the
    // gate adds is the verdict, per product, in the response and
    // the audit log — so an admin approving a batch sees which
    // products are fully verified and what each one is missing,
    // instead of publishing blind.
    // Phase 5, WS1 (C1): the verdict now reads the ACTUAL
    // per-product gate outcome recorded in the loop above — not a
    // recomputed stamp from the client-carried check time. A row
    // whose gate refused (or never ran) reads unverified here,
    // exactly as it was stored.
    const planBySlug = new Map(plans.map((p) => [p.product.slug, p]));
    const verification = inserted.map((slug) => {
      const plan = planBySlug.get(slug);
      const outcome = gateOutcomes.get(slug) ?? {
        verified: false,
        reason: 'not-recorded',
      };
      const verdict = isFullyVerified({
        name: plan?.product.name ?? null,
        brand: plan?.product.brand ?? null,
        category: plan?.product.category ?? null,
        description: plan?.product.description ?? null,
        modelNumber: plan?.product.model_number ?? null,
        gtin: plan?.product.gtin ?? null,
        imageUrl: plan?.product.image_url ?? null,
        priceVerificationStatus: outcome.verified ? 'verified' : 'unverified',
        priceVerifiedAt: outcome.verified ? checkedAt : null,
        specCount: 0,
        imageCount: 0,
        merchantCount: 1,
        hasRealMerchantListing: plan?.merchantProduct.merchantSku ? true : null,
        hasPriceSource: true,
      });
      return {
        slug,
        fullyVerified: verdict.fullyVerified,
        missing: verdict.missing,
        priceVerified: outcome.verified,
        verificationReason: outcome.reason,
      };
    });
    const fullyVerifiedCount = verification.filter((v) => v.fullyVerified).length;

    // Provenance for the batch: products/merchant_products have no
    // `source` column, so the origin is recorded here — 'manual-intake'
    // for CSV batches, 'ebay-browse-api' for eBay preview batches.
    // Section 20, §12 #98 — audited via recordAdminAction (uniform
    // schema + IP capture) instead of the old direct insert. The
    // helper never throws and logs an insert failure via
    // logger.warn, so audit loss stays visible without failing
    // the batch that was already approved.
    // Phase 4 (security, M6): the audit result is captured — a
    // failed audit insert is surfaced as `auditLogged: false` in
    // the response below instead of silently losing the trail for
    // a batch that confers verification stamps.
    const audit = await recordAdminAction(
      service,
      auth.userId,
      'catalog_intake_approve',
      'products',
      null,
      {
        source,
        // Phase 5, WS1 (C1) — the binding decision for this
        // batch. `preview_token_id` is the single-use key the
        // replay lookup searches for (see
        // isPreviewTokenConsumedInAuditLog); it is recorded only
        // for an eligible binding.
        previewBinding: bindingDecision.binding,
        previewBindingReason: bindingDecision.reason,
        ...(bindingDecision.tokenId
          ? { preview_token_id: bindingDecision.tokenId }
          : {}),
        inserted,
        skipped,
        reviewed: review.summary,
        // Section 17, Stage C item 15: every row went through
        // pending → published — unless legacyMode, where migration
        // 045 is unapplied and the status column does not exist.
        publication: legacyMode ? 'legacy-no-status-column' : 'pending-then-published',
        // FINAL 100% (W3, F-P1-14/F-P1-35): the freshness stamp
        // is a real check date only for eBay batches that carried
        // a preview time; manual rows carry no check date (the DB
        // default still stamps on create — see
        // services/intake-evidence.ts). History points recorded
        // per approved row, with skip reasons.
        dataFreshnessEvidence:
          source === EBAY_INTAKE_SOURCE && checkedAt
            ? 'preview-check'
            : 'none-no-check-date',
        priceHistoryRecorded,
        priceHistorySkipped,
        // FINAL 100% (W1, F-P1-06) — the publish-gate verdict:
        // how many of this batch's products are fully verified.
        // (Publishing itself is unchanged — the gate reports, it
        // does not block.)
        fullyVerifiedCount,
      },
      getClientIp(request)
    );

    return apiSuccess({
      source,
      // Phase 5, WS1 (C1) — how this batch's verification was
      // (or was not) proven. 'verified' means a signed preview
      // binding held AND the 9-point gate passed per product (see
      // `verification` below); anything else means every row in
      // this batch is UNVERIFIED.
      previewBinding: {
        status: bindingDecision.binding,
        reason: bindingDecision.reason,
      },
      inserted,
      skipped,
      // Phase 4 (security, M6): false when the audit-log insert
      // failed — the batch succeeded but its trail is missing.
      auditLogged: audit?.ok ?? false,
      ...(warnings.length > 0 ? { warnings } : {}),
      // FINAL 100% (W1, F-P1-06) — per-product fully-verified
      // verdict for this batch (see the gate comment above).
      verification,
      summary: review.summary,
      publication: legacyMode ? 'legacy-no-status-column' : 'pending-then-published',
      // Final 100%, F-P2-45 — how many rejected rows were durably
      // stored for /admin/ingestion-failures. `rejectionsStore`
      // appears only when the store did not take them (migration
      // 048 unapplied → 'missing-table'), so the admin knows the
      // trail is unavailable rather than empty.
      ...(rejectionRecords.length > 0
        ? {
            rejections: rejectionRecords.length,
            rejectionsRecorded,
            ...(rejectionsStore !== 'inserted' ? { rejectionsStore } : {}),
          }
        : {}),
      // FINAL 100% (W3, F-P1-14): only a real check date for eBay
      // batches; manual batches carry no check date — the
      // products' data_freshness column still gets the DB default
      // on create (migration-gated fix), and must not be read as a
      // validation date.
      dataFreshnessEvidence:
        source === EBAY_INTAKE_SOURCE && checkedAt
          ? 'preview-check'
          : 'none-no-check-date',
      priceHistory: {
        recorded: priceHistoryRecorded,
        skipped: priceHistorySkipped,
      },
      // Section 20, #6: only present when a model number was
      // dropped — the admin re-enters it after applying 055.
      ...(modelNumberUnsupported ? { modelNumberUnsupported: true } : {}),
      ...(source === EBAY_INTAKE_SOURCE
        ? bindingDecision.verdict === 'eligible' && checkedAt
          ? {
              // Sections 21–25, Stage D (R2): the label carries
              // the preview check time when it was recorded; when
              // it was not carried, the note says so instead of
              // claiming an approve-time check.
              checkedAt,
              priceNote: `Live eBay asking prices, checked ${checkedAt}. Each approved price was also recorded as a price-history observation (source: ebay-browse-api)${priceHistoryRecorded > 0 ? ` — ${priceHistoryRecorded} recorded` : ''}. No Deal Score and no alerts were created from these listings.`,
            }
          : {
              // Phase 5, WS1 (C1): no verifiable preview binding
              // — these rows are UNVERIFIED and must never be
              // labelled as live-checked prices.
              priceNote: `Unverified prices — no verifiable preview binding (${bindingDecision.reason}). These rows were inserted as unverified; they carry no live-check claim. No Deal Score and no alerts were created from these listings.`,
            }
        : {}),
    });
  }

  return badRequest('Unknown action — expected "preview" or "approve"');
}
