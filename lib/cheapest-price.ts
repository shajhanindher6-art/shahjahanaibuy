/**
 * H-06 Consolidated Currency & Retailer Hardening (Task 2) — shared
 * currency-safe helpers for every consumer of `LowestMerchantPrice`.
 *
 * Owner-approved rule (binding):
 *   1. Show the cheapest retailer separately for each original currency.
 *   2. Optionally show an FX-estimated USD comparison marked "≈".
 *   3. Display FX source and feed date wherever estimated conversion
 *      is shown.
 *   4. Never overwrite or misrepresent the original retailer
 *      price/currency.
 *   5. If currency is unknown or FX data is missing/stale/invalid,
 *      suppress the estimated comparison. Never guess.
 *
 * Pure functions only (no I/O): the suppression decisions already
 * live in services/products.ts (`estimateUsdForEntry`); these
 * helpers only READ the resulting per-currency entries. Nothing
 * here converts a price, invents a currency, or fabricates an FX
 * rate — `estimatedUsd` is null exactly when Task 1 suppressed it.
 */

import type {
  CheapestPriceInCurrency,
  LowestMerchantPrice,
} from '@/services/products';
import { formatFxShortLabel } from '@/lib/fx-status';

/** Label rendered whenever a price's currency was never recorded. */
export const CURRENCY_NOT_RECORDED_LABEL = 'currency not recorded';

/** The per-currency cheapest entries, or [] when there is no price. */
export function cheapestEntries(
  lowest: LowestMerchantPrice | null | undefined
): CheapestPriceInCurrency[] {
  return lowest?.cheapestByCurrency ?? [];
}

/** The first per-currency entry (lowest FX estimate first, see Task 1). */
export function firstCheapestEntry(
  lowest: LowestMerchantPrice | null | undefined
): CheapestPriceInCurrency | null {
  return lowest?.cheapestByCurrency[0] ?? null;
}

/**
 * Lowest FX-estimated USD comparison across currencies, or null
 * when every entry's estimate is suppressed. This is the ONLY
 * cross-currency comparable key: it is an APPROXIMATE comparison
 * ("≈"), never a retailer price, and a static-source estimate in
 * it must never decide a "cheapest" badge on its own. Raw
 * per-currency prices are never compared across currencies.
 */
export function lowestEstimatedUsd(
  lowest: LowestMerchantPrice | null | undefined
): number | null {
  let min: number | null = null;
  for (const entry of cheapestEntries(lowest)) {
    if (entry.estimatedUsd !== null && Number.isFinite(entry.estimatedUsd)) {
      min = min === null ? entry.estimatedUsd : Math.min(min, entry.estimatedUsd);
    }
  }
  return min;
}

/**
 * The recorded-USD entry, or null when there is none. An assumed-
 * USD entry (currencyAssumed) is NOT a recorded USD entry and is
 * never returned here — callers that need an honest `price` for a
 * legacy USD-only field use this, so a mixed-currency or
 * assumed-currency price can never leak into a bare USD number.
 */
export function recordedUsdEntry(
  lowest: LowestMerchantPrice | null | undefined
): CheapestPriceInCurrency | null {
  for (const entry of cheapestEntries(lowest)) {
    if (
      entry.currencyCode === 'USD' &&
      !entry.currencyAssumed &&
      !entry.unknownCurrencyId
    ) {
      return entry;
    }
  }
  return null;
}

/**
 * Format an amount that is ALREADY in `currencyCode` — never a
 * conversion. Falls back to "<CODE> <amount>" when the code is not
 * a valid ISO 4217 code for Intl, instead of throwing or guessing
 * a different currency.
 */
export function formatAmountInCurrency(
  amount: number,
  currencyCode: string,
  locale = 'en-US'
): string {
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: currencyCode,
    }).format(amount);
  } catch {
    return `${currencyCode} ${amount.toFixed(2)}`;
  }
}

/** Format a plain USD amount (estimates and recorded USD prices). */
export function formatUsdAmount(amount: number): string {
  return formatAmountInCurrency(amount, 'USD');
}

/**
 * Short honest FX provenance for one entry's estimate, reusing the
 * lib/fx-status wording ("live daily rate · 10 Nov 2026" /
 * "approx. static rate"). Returns null when the entry carries no
 * approximate estimate at all (recorded-USD identity: exact, no
 * "≈" needed). An assumed-USD entry has no FX source — its
 * caveat is the unrecorded currency itself, not a rate.
 */
export function fxEstimateLabel(entry: CheapestPriceInCurrency): string | null {
  if (entry.estimatedUsd === null || !entry.fxApproximate) return null;
  if (entry.fxSource === 'live' || entry.fxSource === 'static') {
    return formatFxShortLabel(
      { source: entry.fxSource, fetchedAt: entry.fxFetchedAt },
      false
    );
  }
  if (entry.currencyAssumed) return CURRENCY_NOT_RECORDED_LABEL;
  return null;
}

/**
 * Full FX-estimated USD comparison line for one entry, e.g.
 * "≈ $123.45 · live daily rate · 10 Nov 2026" or
 * "≈ $123.45 · approx. static rate". Null when there is no
 * approximate estimate to show (suppressed estimate, or a
 * recorded-USD identity). Callers render this UNDER the entry's
 * original-price line, never in place of it.
 */
export function fxEstimateLine(entry: CheapestPriceInCurrency): string | null {
  if (entry.estimatedUsd === null || !entry.fxApproximate) return null;
  const label = fxEstimateLabel(entry);
  return label
    ? `≈ ${formatUsdAmount(entry.estimatedUsd)} · ${label}`
    : `≈ ${formatUsdAmount(entry.estimatedUsd)}`;
}
