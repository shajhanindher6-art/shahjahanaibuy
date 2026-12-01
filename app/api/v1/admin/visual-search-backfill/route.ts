/**
 * API v1 admin visual-search backfill endpoint (Delta 1).
 * POST /api/v1/admin/visual-search-backfill — embed the catalog.
 *
 * Admin only (requireAdmin) + 10/min rate limit. Embeds each catalog
 * product's name + brand + description with all-MiniLM-L6-v2 and
 * upserts the 384-dim vector into product_embeddings.
 *
 * Body: { force?: boolean }
 * - force omitted/false: only products WITHOUT an embedding are
 *   embedded (resumable — a run cut short by the free-tier function
 *   timeout can simply be called again to finish the rest).
 * - force true: re-embed every product, replacing stored vectors.
 *
 * Honest states: no HF_API_TOKEN → 503; embeddings table missing →
 * 503 with the exact owner step; per-product failures are reported
 * in the response (failed[]) instead of failing the whole run.
 * Nothing is ever embedded from a user photo — catalog text only.
 */

import type { NextRequest } from 'next/server';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/config/logger';
import { apiSuccess, internalError, serviceUnavailable } from '@/lib/api/responses';
import { logApiRequest, rateLimitResponse, requireAdmin, getClientIp } from '@/lib/api/middleware';
import { checkCsrfOrigin } from '@/lib/api/csrf';
import { recordAdminAction } from '@/services/admin';
import {
  adminVisualSearchBackfillSchema,
  invalidBodyResponse,
  validateBody,
} from '@/lib/api/validation';
import {
  embedText,
  isVectorSearchConfigured,
  productEmbeddingText,
} from '@/services/visual-search';
import { checkProductIdentity } from '@/services/identity-guard';

import { logApiError } from '@/lib/api/error-logging';
function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return error.code === '42P01' || error.code === 'PGRST205';
}

export async function POST(request: NextRequest) {
  // Section 19, item 96: a throw used to yield an unlogged Next 500.
  // The whole handler is wrapped so failures return the generic
  // error envelope instead.
  try {
    logApiRequest(request, { endpoint: 'admin-visual-search-backfill' });

    const auth = await requireAdmin(request);
    if ('error' in auth) return auth.error;

    const limited = await rateLimitResponse(`visual-search-backfill:${auth.userId}`, 10);
    if (limited) return limited;

    // Sections 21–25, Stage G, G-P1-3 — CSRF Origin check
    // (cookie-authed mutation; absent Origin fails open for
    // non-browser clients). The middleware layer checks this too.
    const csrf = checkCsrfOrigin(request);
    if (csrf) return csrf;

    if (!isVectorSearchConfigured()) {
      return serviceUnavailable(
        'Hugging Face API token is not configured. Set HF_API_TOKEN first (see docs/visual-search.md).'
      );
    }

    const service = createSupabaseServiceClient();
    if (!service) {
      return serviceUnavailable('Database service client is not configured.');
    }

    const body = await request.json().catch(() => null);
    // Sections 21–25, Stage G, G-P2-1 — shared Zod shape gate
    // (force must be a boolean when present; runs after the
    // config checks so a missing HF token still 503s).
    const invalid = invalidBodyResponse(
      validateBody(adminVisualSearchBackfillSchema, body ?? {}),
    );
    if (invalid) return invalid;
    const force = body?.force === true;

    const { data: products, error: productsError } = await service
      .from('products')
      // Phase 4 (security, M1): gtin is selected so the identity
      // guard's GTIN leg can fire (gtin exists since migration
      // 002). model_number lives in a separate best-effort read
      // below — migration 055 is unapplied-live-unknown, and a
      // 42703 here must never fail the whole backfill.
      .select('id, slug, name, brand, description, gtin')
      .is('deleted_at', null)
      .order('name', { ascending: true });
    if (productsError) {
      logger.error('visual-search-backfill: product fetch failed', { error: productsError.message });
      return internalError('Could not load the catalog.');
    }
    const catalog = (products ?? []) as Array<{
      id: string;
      slug: string;
      name: string;
      brand: string | null;
      description: string | null;
      gtin?: string | null;
    }>;

    // Phase 4 (security, M1) — model numbers, best-effort: the
    // column exists only after migration 055. Any failure reads
    // as "no model number recorded" — the GTIN leg above still
    // runs, and the backfill never fails for a missing column.
    const modelById = new Map<string, string | null>();
    try {
      const { data: modelRows, error: modelError } = await service
        .from('products')
        .select('id, model_number')
        .is('deleted_at', null);
      if (!modelError) {
        for (const row of (modelRows ?? []) as Array<{
          id: string;
          model_number?: string | null;
        }>) {
          modelById.set(
            row.id,
            typeof row.model_number === 'string' && row.model_number.trim() !== ''
              ? row.model_number
              : null
          );
        }
      }
    } catch {
      // No model numbers — the guard runs on GTIN/name/brand.
    }

    // Which products already have an embedding? Skipped unless force.
    const { data: existing, error: existingError } = await service
      .from('product_embeddings')
      .select('product_id');
    if (existingError) {
      if (isMissingTableError(existingError)) {
        return serviceUnavailable(
          'Product embeddings table is not set up yet. Run supabase/add-visual-embeddings.sql in the Supabase SQL Editor first (see docs/visual-search.md).'
        );
      }
      logger.error('visual-search-backfill: embedding lookup failed', { error: existingError.message });
      return internalError('Could not check existing embeddings.');
    }
    const embeddedIds = new Set(
      ((existing ?? []) as Array<{ product_id: string }>).map((row) => row.product_id)
    );

    const todo = force ? catalog : catalog.filter((p) => !embeddedIds.has(p.id));
    const alreadyEmbedded = catalog.length - todo.length;

    let embedded = 0;
    const failed: Array<{ slug: string; error: string }> = [];
    // Phase 3 (G8) — products held by the identity guard (see the
    // check inside the loop): duplicates of another catalog row,
    // or rows the matcher could not clear. Held, never embedded.
    const held: Array<{ slug: string; reason: string }> = [];

    for (const product of todo) {
      // Phase 3 (G8) — identity guard. The catalog may hold two
      // rows for one product (different slugs); embedding both
      // pollutes visual search with a duplicate. The fail-closed
      // pipeline matcher runs per product, excluding its own row
      // (a product is never its own duplicate); a duplicate or a
      // matcher failure is HELD — not embedded — and reported in
      // `held[]` for manual review. Held products are retried on
      // the next run once the duplicate is resolved.
      const identity = await checkProductIdentity(
        service,
        {
          name: product.name,
          slug: product.slug,
          brand: product.brand,
          // Phase 4 (security, M1): GTIN + model number reach the
          // guard, so its GTIN/model legs can fire — two products
          // sharing a GTIN are held even when their slugs differ.
          gtin: product.gtin ?? null,
          modelNumber: modelById.get(product.id) ?? null,
        },
        { excludeProductId: product.id }
      );
      if (!identity.ok) {
        held.push({ slug: product.slug, reason: identity.reason });
        continue;
      }
      const text = productEmbeddingText({
        name: product.name,
        brand: product.brand,
        description: product.description,
      });
      const result = await embedText(text);
      if (!result.ok) {
        failed.push({ slug: product.slug, error: result.error });
        continue;
      }
      const { error: upsertError } = await service.from('product_embeddings').upsert(
        {
          product_id: product.id,
          embedding: result.value,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'product_id' }
      );
      if (upsertError) {
        if (isMissingTableError(upsertError)) {
          return serviceUnavailable(
            'Product embeddings table is not set up yet. Run supabase/add-visual-embeddings.sql in the Supabase SQL Editor first (see docs/visual-search.md).'
          );
        }
        logger.error('visual-search-backfill: upsert failed', {
          slug: product.slug,
          error: upsertError.message,
        });
        failed.push({ slug: product.slug, error: 'Could not store the embedding.' });
        continue;
      }
      embedded++;
    }

    // Section 18, item 14 — audit the backfill run. recordAdminAction
    // never throws: a logging failure is recorded by the logger and
    // never fails the admin action itself.
    await recordAdminAction(
      service,
      auth.userId,
      'visual_search_backfill',
      'product_embeddings',
      null,
      {
        total: catalog.length,
        alreadyEmbedded,
        embedded,
        failed: failed.length,
        failedSlugs: failed.map((f) => f.slug),
        held: held.length,
        heldSlugs: held.map((h) => h.slug),
        force,
      },
      getClientIp(request)
    );

    return apiSuccess(
      {
        total: catalog.length,
        alreadyEmbedded,
        embedded,
        failed,
        held,
      },
      200,
      {
        note:
          failed.length > 0
            ? 'Some products failed to embed — see failed[]. Re-running this route retries only the products still missing an embedding.'
            : held.length > 0
              ? 'Some products were held by the identity guard — see held[]. Resolve the duplicate, then re-run to embed them.'
              : 'Catalog embeddings are up to date. Re-run with { force: true } to re-embed everything.',
      }
    );
  } catch (err) {
    logApiError(err, { request, route: 'admin.visual-search-backfill', status: 500 });
    logger.error('admin-visual-search-backfill: unexpected error', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    return internalError('Visual search backfill failed.');
  }
}
