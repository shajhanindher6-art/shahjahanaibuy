/**
 * Pure carbon-label core (Phase 5, WS5).
 *
 * This is the verbatim `resolveCarbonLabel` from lib/sustainability.ts,
 * moved here so the product page can use it WITHOUT importing that
 * module. lib/sustainability.ts mixes this pure function with server
 * data access (`getProducts` from services/products.ts, used by
 * getRepairabilityDatabase) — and services/products.ts pulls in
 * lib/cache → lib/api/rate-limit → @upstash/ratelimit + @upstash/redis
 * (~10 kB gzip) into any client bundle that imports the label. That
 * chain was ~10 kB of the product page's 350 kB First Load JS.
 *
 * This module imports ONLY the two pure services the label needs
 * (services/eco-footprint.ts, services/hardware-endurance.ts), both
 * of which are already in the product page's First Load via the
 * transparency/sparkline chain — so this move adds nothing and
 * removes the server-only chain. No logic changed: the function,
 * types and source-note strings are byte-identical to the
 * lib/sustainability.ts version.
 *
 * lib/sustainability.ts re-exports everything here, so existing
 * importers (app/sustainability/page.tsx, lib/eco-coach.ts,
 * getSustainabilitySummary) keep working unchanged.
 */

import {
  estimateFootprint,
  bandLabel,
  type EcoBand,
  type EcoEstimate,
} from '@/services/eco-footprint';
import {
  sustainabilityFromRecorded,
  recordedBandLabel,
} from '@/services/hardware-endurance';

export type CarbonKind = 'recorded' | 'estimate' | 'unknown';

export interface CarbonLabel {
  kind: CarbonKind;
  /** kg CO2e, or null when unknown. */
  kgCO2e: number | null;
  /** Band (A+–E) against the category baseline, or null when unknown. */
  band: EcoBand | null;
  /** Category baseline in kg CO2e, or null when the category is unknown. */
  categoryBaseKg: number | null;
  /** The exact source line the UI must show next to the number. */
  sourceNote: string;
}

/**
 * One carbon label for a product. Recorded beats estimate; estimate
 * is labeled as an estimate; unknown shows no number. Pure — no I/O.
 */
export function resolveCarbonLabel(input: {
  recordedKg: number | null | undefined;
  category: string | null | undefined;
  priceUsd: number | null | undefined;
}): CarbonLabel {
  const recorded = sustainabilityFromRecorded({
    carbonFootprintKg: input.recordedKg,
    category: input.category,
  });
  if (recorded.status === 'recorded' && recorded.kgCO2e !== null) {
    return {
      kind: 'recorded',
      kgCO2e: recorded.kgCO2e,
      band: recorded.band,
      categoryBaseKg: recorded.categoryBaseKg,
      sourceNote:
        recorded.band !== null
          ? `Recorded footprint — ${recordedBandLabel(recorded.band)}.`
          : 'Recorded footprint — no category baseline to rank it against.',
    };
  }

  const estimate: EcoEstimate | null = estimateFootprint(input.category, input.priceUsd);
  if (estimate !== null) {
    return {
      kind: 'estimate',
      kgCO2e: estimate.kgCO2e,
      band: estimate.band,
      categoryBaseKg: estimate.categoryBaseKg,
      sourceNote: `Estimate only — not a certified lifecycle assessment. ${bandLabel(estimate.band)}.`,
    };
  }

  return {
    kind: 'unknown',
    kgCO2e: null,
    band: null,
    categoryBaseKg: null,
    sourceNote: 'No carbon data recorded for this product, and its category has no estimate baseline.',
  };
}
