/**
 * Phase 2 — provider → price-source mapping.
 *
 * Pure functions, no DB, no network.
 *
 * The `price_history.source` / `products.price_source` values are
 * constrained by a DB CHECK to exactly three values
 * (services/price-verification.ts `PRICE_SOURCES`):
 *   'manual-intake' | 'ebay-browse-api' | 'merchant-feed'
 *
 * There is no 'bestbuy-api', 'walmart-api' or 'cj-feed' value:
 * extending the enum needs a migration (owner-gated), so until
 * that migration exists, Best Buy / Walmart / CJ prices record
 * under the honest umbrella 'merchant-feed' — they ARE merchant
 * feed prices, and the provider key is preserved in the raw
 * record. This helper is the single place that mapping lives,
 * so the day the enum is extended the change is one function.
 *
 * Unknown providers map to null — never silently to a source
 * they did not come from.
 */

/** The DB-legal price sources that are genuine merchant sources (not manual). */
export const MERCHANT_PRICE_SOURCES = ['ebay-browse-api', 'merchant-feed'] as const;

/** All DB-legal price sources (mirrors the DB CHECK + PRICE_SOURCES). */
export const ALL_PRICE_SOURCES = [
  'manual-intake',
  'ebay-browse-api',
  'merchant-feed',
] as const;

export type PriceSource = (typeof ALL_PRICE_SOURCES)[number];

function canonicalProviderKey(providerKey: string): string {
  return providerKey.toLowerCase().replace(/-/g, '').trim();
}

/**
 * Map a provider key to the DB-legal price source its prices
 * record under, or null for an unknown provider.
 */
export function priceSourceForProvider(providerKey: string | null | undefined): PriceSource | null {
  if (!providerKey) return null;
  switch (canonicalProviderKey(providerKey)) {
    case 'ebay':
      return 'ebay-browse-api';
    case 'bestbuy':
    case 'walmart':
    case 'cj':
    case 'dhgate':
    case 'csv':
      return 'merchant-feed';
    case 'manual':
    case 'manualintake':
      return 'manual-intake';
    default:
      return null;
  }
}

/** True when the source is a genuine merchant source (not manual intake). */
export function isMerchantPriceSource(source: string | null | undefined): boolean {
  return source === 'ebay-browse-api' || source === 'merchant-feed';
}
