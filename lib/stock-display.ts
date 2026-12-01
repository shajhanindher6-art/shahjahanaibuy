/**
 * Cycle 3 (M-61) — honest stock display from the `availability`
 * text column, the source of truth for stock state.
 *
 * The `in_stock` boolean on merchant_products / product_variants
 * is NOT NULL (migrations 005 / 004), so it cannot express
 * "unknown" — and intake rows carry `in_stock: true` with
 * `availability: 'unknown'` deliberately (the price lookup
 * filters on the boolean; see services/intake-evidence.ts).
 * Every surface that rendered stock from the boolean therefore
 * asserted "In stock" for listings nobody ever checked. These
 * helpers derive the display from `availability` instead:
 *
 *   - 'in_stock'     → In stock (known buyable now)
 *   - 'limited'      → Limited stock (known buyable, low)
 *   - 'out_of_stock' → Out of stock (known not buyable)
 *   - 'preorder'     → Pre-order (buyable later, not in stock)
 *   - 'unknown' (or anything else / null) → Stock unknown
 *
 * Pure functions, no DB, no network. The labels are plain
 * English strings (the product-detail table already renders
 * stock in plain English); localizing 'Stock unknown' into the
 * 20-language dictionary is a follow-up — the i18n parity test
 * requires the same key set in every locale, so a new DictKey
 * cannot be added to one language alone.
 */

/** Availability values a source may supply (see services/intake-evidence.ts). */
export type StockAvailability =
  | 'in_stock'
  | 'out_of_stock'
  | 'limited'
  | 'preorder'
  | 'unknown';

/** The three stock states a shopper can be shown. */
export type StockState = 'in_stock' | 'out_of_stock' | 'unknown';

/**
 * The display state + label for one listing's availability.
 * Unknown input (null, blank, or a value outside the enum) is
 * 'unknown' — never guessed in either direction: an unobserved
 * listing is neither "In stock" nor "Out of stock".
 */
export function stockStateForAvailability(
  availability: string | null | undefined
): { state: StockState; label: string } {
  switch ((availability ?? '').trim().toLowerCase()) {
    case 'in_stock':
      return { state: 'in_stock', label: 'In stock' };
    case 'limited':
      return { state: 'in_stock', label: 'Limited stock' };
    case 'out_of_stock':
      return { state: 'out_of_stock', label: 'Out of stock' };
    case 'preorder':
      return { state: 'unknown', label: 'Pre-order' };
    default:
      return { state: 'unknown', label: 'Stock unknown' };
  }
}

/**
 * True when the listing is known buyable right now ('in_stock'
 * or 'limited'). Used where a boolean is genuinely needed —
 * e.g. deal urgency, which must not fire for a listing whose
 * buyability is unknown. 'preorder' and 'unknown' are false:
 * no urgency is claimed for a listing that cannot be bought
 * today.
 */
export function isKnownBuyable(availability: string | null | undefined): boolean {
  const normalized = (availability ?? '').trim().toLowerCase();
  return normalized === 'in_stock' || normalized === 'limited';
}

/**
 * Aggregate stock label across a product's listings (compare
 * page): any known-buyable listing → 'In Stock'; else any
 * listing whose stock is unknown or pre-order → 'Stock unknown';
 * else (every listing known out of stock, or no listings at
 * all) → 'Out of Stock'. An unknown listing must never render
 * as "Out of Stock" — that would claim a checked absence nobody
 * observed.
 */
export function aggregateStockLabel(
  availabilities: Array<string | null | undefined>
): string {
  let sawUnknown = false;
  for (const availability of availabilities) {
    const normalized = (availability ?? '').trim().toLowerCase();
    if (normalized === 'in_stock' || normalized === 'limited') return 'In Stock';
    if (normalized === 'out_of_stock') continue;
    sawUnknown = true;
  }
  return sawUnknown ? 'Stock unknown' : 'Out of Stock';
}

/**
 * The compare-page badge for a product's listings: the aggregate
 * label plus its Badge variant ('default' for in stock,
 * 'secondary' for unknown — neutral, not an alarm — and
 * 'destructive' only when every listing is known out of stock).
 */
export function stockBadgeForAvailabilities(
  availabilities: Array<string | null | undefined>
): { label: string; variant: 'default' | 'secondary' | 'destructive' } {
  const label = aggregateStockLabel(availabilities);
  return {
    label,
    variant:
      label === 'In Stock' ? 'default' : label === 'Stock unknown' ? 'secondary' : 'destructive',
  };
}
