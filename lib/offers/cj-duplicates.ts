/**
 * Phase 2 — in-batch duplicate-GTIN detection for the CJ feed
 * importer (lib/offers/cj-duplicates.ts).
 *
 * Pure functions, no DB, no network.
 *
 * The analyzer already counts duplicate GTINs in a feed file,
 * but the importer never surfaced them: it upserts on
 * (network, advertiser_id, external_product_id) only, so two
 * rows with the same GTIN from different sellers merge into the
 * run silently — the run record cannot tell "5 offers for 5
 * products" from "5 offers for 4 products".
 *
 * Two sellers CAN legitimately list the same GTIN, so a
 * duplicate is a catalog-identity signal, not a reason to drop
 * a row: the detector counts later occurrences (the first
 * occurrence is kept) and the importer records the count in its
 * run stats. Only GS1-valid GTINs count — an invalid GTIN
 * cannot identify a product, so it is a data-quality issue,
 * not an identity match.
 */

import { validateGtin } from '@/lib/gtin';

export interface DuplicateGtinGroup {
  /** Normalized GTIN (digits only). */
  gtin: string;
  /** Index of the first row carrying this GTIN. */
  firstIndex: number;
  /** Indices of the later rows carrying the same GTIN. */
  duplicateIndices: number[];
}

/**
 * Find the GTINs that appear more than once in a batch of rows,
 * with the indices of each later occurrence. Rows without a
 * GTIN, and rows whose GTIN fails GS1 validation, are ignored.
 */
export function findDuplicateGtins(
  rows: Array<{ gtin?: string | null }>
): DuplicateGtinGroup[] {
  const seen = new Map<string, { firstIndex: number; duplicateIndices: number[] }>();
  rows.forEach((row, index) => {
    const check = validateGtin(row.gtin ?? null);
    if (!check.valid || !check.normalized) return;
    const existing = seen.get(check.normalized);
    if (existing) {
      existing.duplicateIndices.push(index);
    } else {
      seen.set(check.normalized, { firstIndex: index, duplicateIndices: [] });
    }
  });
  const groups: DuplicateGtinGroup[] = [];
  for (const [gtin, { firstIndex, duplicateIndices }] of seen) {
    if (duplicateIndices.length > 0) {
      groups.push({ gtin, firstIndex, duplicateIndices });
    }
  }
  return groups;
}

/** How many rows in the batch are later occurrences of an already-seen GTIN. */
export function countDuplicateGtinRows(rows: Array<{ gtin?: string | null }>): number {
  return findDuplicateGtins(rows).reduce(
    (total, group) => total + group.duplicateIndices.length,
    0
  );
}
