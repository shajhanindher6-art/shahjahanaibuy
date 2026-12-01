/**
 * API v1 admin single-product endpoint (Section 20, §12 #69).
 * GET / PATCH / DELETE /api/v1/admin/products/[id] — admin only.
 *
 * - GET: one product, any status (pending / rejected included).
 *   Guarded by requireAdmin (read-only — no permission is
 *   defined for reads).
 * - PATCH / DELETE: guarded by `requirePermission(...,
 *   'manage:products')` (Sections 21–25, Stage G, G-P1-1) —
 *   only admins pass: `requirePermission` calls `requireAdmin`
 *   first, so a merchant never reaches the permission check and
 *   its seeded `manage:products` is unreachable through this
 *   guard. The edit is recorded in
 *   admin_audit_logs via recordAdminAction (best effort, never
 *   fails the edit).
 * - DELETE: SOFT delete (deleted_at). Catalog rows are never hard
 *   deleted, so a mistaken delete is reversible from the database.
 */

import type { NextRequest } from 'next/server';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import {
  apiSuccess,
  badRequest,
  internalError,
  notFound,
  validationError,
} from '@/lib/api/responses';
import {
  logApiRequest,
  requireAdmin,
  rateLimitResponse,
  getClientIp,
} from '@/lib/api/middleware';
import {
  deleteAdminProduct,
  getAdminProductById,
  updateAdminProduct,
  validateAdminProductPatch,
} from '@/services/admin-products';
import { recordAdminAction } from '@/services/admin';
import { requirePermission } from '@/lib/admin-permissions';
import { checkCsrfOrigin } from '@/lib/api/csrf';
import { logApiError } from '@/lib/api/error-logging';
import {
  adminProductPatchSchema,
  invalidBodyResponse,
  validateBody,
} from '@/lib/api/validation';

export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  logApiRequest(request, { endpoint: 'admin.products.get', id: params.id });
  const limited = await rateLimitResponse(`admin-products-get:${getClientIp(request)}`, 60);
  if (limited) return limited;

  const auth = await requireAdmin(request);
  if ('error' in auth) return auth.error;

  const service = createSupabaseServiceClient();
  if (!service) {
    return internalError('Admin products unavailable: service client not configured');
  }

  try {
    const { product, columnsMissing } = await getAdminProductById(service, params.id, { adminUserId: auth.userId });
    if (!product) return notFound('Product not found');
    return apiSuccess({ ...product, columnsMissing });
  } catch (err) {
    logApiError(err, { request, route: 'admin.products.get', status: 500 });
    return internalError('Failed to fetch product');
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  logApiRequest(request, { endpoint: 'admin.products.patch', id: params.id });
  const limited = await rateLimitResponse(`admin-products-patch:${getClientIp(request)}`, 30);
  if (limited) return limited;

  // Sections 21–25, Stage G, G-P1-3 — CSRF Origin check
  // (cookie-authed mutation; absent Origin fails open for
  // non-browser clients). The middleware layer checks this too.
  const csrf = checkCsrfOrigin(request);
  if (csrf) return csrf;

  // Sections 21–25, Stage G, G-P1-1 — permission-checked guard.
  // NOTE (Overnight B3, M-8): the old comment claimed the
  // merchant role passes `manage:products` here — that is wrong.
  // `requirePermission` calls `requireAdmin` FIRST, so a merchant
  // is rejected before the permission check ever runs; the check
  // only ever passes for admins. The merchant's seeded
  // `manage:products` is unreachable through this guard (making
  // it reachable means relaxing requireAdmin — out of scope here;
  // do NOT restructure requirePermission).
  const auth = await requirePermission(request, 'manage:products');
  if ('error' in auth) return auth.error;

  const service = createSupabaseServiceClient();
  if (!service) {
    return internalError('Admin products unavailable: service client not configured');
  }

  try {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return badRequest('A JSON object body is required.');
    }
    // Sections 21–25, Stage G, G-P2-1 — shared Zod shape gate
    // (type/bounds only, incl. the GS1 check-digit gate on gtin).
    // The ORIGINAL body goes to validateAdminProductPatch below
    // (never the stripped `data`), so its unknown-field rejection
    // and 422 messages are preserved.
    const invalid = invalidBodyResponse(validateBody(adminProductPatchSchema, body));
    if (invalid) return invalid;
    const validated = validateAdminProductPatch(body);
    // Narrow on patch (not on error truthiness — `error: string`
    // includes '' so a truthiness check would not narrow the union).
    if (validated.patch === null) return validationError(validated.error);

    const { product, error } = await updateAdminProduct(service, params.id, validated.patch, { adminUserId: auth.userId });
    if (!product) {
      if (error === 'Product not found.') return notFound(error);
      return internalError(error ?? 'Failed to update product');
    }
    await recordAdminAction(service, auth.userId, 'product_update', 'product', params.id, {
      fields: Object.keys(validated.patch),
    }, getClientIp(request));
    return apiSuccess(product);
  } catch (err) {
    logApiError(err, { request, route: 'admin.products.patch', status: 500 });
    return internalError('Failed to update product');
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  logApiRequest(request, { endpoint: 'admin.products.delete', id: params.id });
  const limited = await rateLimitResponse(`admin-products-delete:${getClientIp(request)}`, 30);
  if (limited) return limited;

  // Sections 21–25, Stage G, G-P1-3 — CSRF Origin check (see PATCH).
  const csrf = checkCsrfOrigin(request);
  if (csrf) return csrf;

  // Sections 21–25, Stage G, G-P1-1 — permission-checked guard
  // (see PATCH).
  const auth = await requirePermission(request, 'manage:products');
  if ('error' in auth) return auth.error;

  const service = createSupabaseServiceClient();
  if (!service) {
    return internalError('Admin products unavailable: service client not configured');
  }

  try {
    const { ok, error } = await deleteAdminProduct(service, params.id, { adminUserId: auth.userId });
    if (!ok) {
      if (error === 'Product not found.') return notFound(error);
      return internalError(error ?? 'Failed to delete product');
    }
    await recordAdminAction(service, auth.userId, 'product_delete', 'product', params.id, {
      softDelete: true,
    }, getClientIp(request));
    return apiSuccess({ deleted: true, id: params.id });
  } catch (err) {
    logApiError(err, { request, route: 'admin.products.delete', status: 500 });
    return internalError('Failed to delete product');
  }
}
