/**
 * Phase 3 (G8) — shared identity guard for product-creating paths
 * that do NOT go through pipeline ingestion.
 *
 * Pipeline ingestion already runs the fail-closed `findDuplicate`
 * check (services/pipeline/ingestion.ts:694). Two paths did not:
 * the admin intake approve step (which validates against a
 * pre-loaded snapshot — `reviewIntakeRows` — so two rows in the
 * SAME batch with the same identity both pass review) and the
 * visual-search backfill (which embeds whatever the catalog holds,
 * duplicates included). Both now call this guard, which reuses the
 * exact same matcher — no second implementation, no weaker rule.
 *
 * Semantics (deliberately stricter than ingestion): a duplicate is
 * HELD, never auto-merged. Intake approve has no merge path, and
 * backfill has nothing to merge into — the row is skipped and
 * reported, and a human reviews it. A matcher failure also holds
 * (fail-closed), exactly like ingestion.
 */

import { findDuplicate } from '@/services/pipeline/deduplication';
import type { NormalizedProduct } from '@/services/pipeline/normalization';
import type { AnySupabaseClient } from '@/lib/supabase/types';
import { logger } from '@/lib/config/logger';

export interface IdentityGuardInput {
  name: string;
  slug: string;
  brand: string | null;
  gtin?: string | null;
  modelNumber?: string | null;
}

export type IdentityGuardResult =
  | { ok: true }
  | {
      ok: false;
      reason: string;
      existingProductId?: string | null;
      matchedBy?: string | null;
    };

/**
 * Build the minimal NormalizedProduct `findDuplicate` needs. Only
 * the identity legs read these fields (GTIN, slug, model+brand,
 * name+brand); the rest are neutral defaults that no leg reads.
 */
function toNormalizedProduct(input: IdentityGuardInput): NormalizedProduct {
  return {
    name: input.name,
    slug: input.slug,
    description: null,
    brand: input.brand,
    category: null,
    imageUrl: null,
    gtin: input.gtin ?? null,
    modelNumber: input.modelNumber ?? null,
    confidenceScore: 0,
    images: [],
    price: 0,
    currency: 'USD',
    availability: 'unknown',
    url: null,
    externalId: '',
    retailerSlug: '',
    raw: undefined,
    specs: [],
    variants: [],
  };
}

/**
 * Run the fail-closed identity check for one product identity.
 * `excludeProductId` skips that row in every leg — for an existing
 * product checked against the rest of the catalog (backfill), so
 * the product is never its own duplicate.
 */
export async function checkProductIdentity(
  supabase: AnySupabaseClient,
  input: IdentityGuardInput,
  opts?: { excludeProductId?: string }
): Promise<IdentityGuardResult> {
  let dedup: Awaited<ReturnType<typeof findDuplicate>>;
  try {
    dedup = await findDuplicate(supabase, toNormalizedProduct(input), opts);
  } catch (err) {
    // The GTIN/slug legs have no internal try/catch — a throw
    // there (network, client error) must hold the row, never
    // propagate as an unhandled failure of the caller's batch.
    const reason = `Duplicate check failed, ingest held (fail-closed): ${String(err)}`;
    logger.warn('Identity guard: duplicate check threw, holding', {
      slug: input.slug,
      error: String(err),
    });
    return { ok: false, reason };
  }

  if (dedup.dedupeError) {
    const reason = `Duplicate check failed, ingest held (fail-closed): ${dedup.dedupeError}`;
    logger.warn('Identity guard: duplicate check failed, holding', {
      slug: input.slug,
      error: dedup.dedupeError,
    });
    return { ok: false, reason };
  }

  if (dedup.isDuplicate && dedup.existingProductId) {
    const reason =
      `Duplicate of existing product ${dedup.existingProductId} ` +
      `(matched by ${dedup.matchedBy ?? 'unknown'}, ` +
      `confidence ${dedup.confidence ?? 'unknown'}) — held for manual review, no auto-merge.`;
    logger.warn('Identity guard: duplicate held', {
      slug: input.slug,
      existingProductId: dedup.existingProductId,
      matchedBy: dedup.matchedBy,
    });
    return {
      ok: false,
      reason,
      existingProductId: dedup.existingProductId,
      matchedBy: dedup.matchedBy,
    };
  }

  return { ok: true };
}
