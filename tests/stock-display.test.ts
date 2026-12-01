/**
 * Cycle 3 (M-61) — honest stock display from the `availability`
 * text column (lib/stock-display.ts).
 *
 * The `in_stock` boolean is NOT NULL, so it cannot express
 * "unknown" — and intake rows carry `in_stock: true` with
 * `availability: 'unknown'`. Surfaces that rendered stock from
 * the boolean asserted "In stock" for listings nobody checked,
 * while the compare page's binary badge rendered unknown
 * availability as "Out of Stock". Both directions are wrong;
 * the helpers below are the single source of truth, and the
 * product-detail + compare surfaces must use them.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  stockStateForAvailability,
  isKnownBuyable,
  aggregateStockLabel,
  stockBadgeForAvailabilities,
} from '@/lib/stock-display';

function repoFile(...parts: string[]): string {
  return fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', ...parts),
    'utf8'
  );
}

describe('stockStateForAvailability', () => {
  it("maps 'in_stock' to In stock", () => {
    expect(stockStateForAvailability('in_stock')).toEqual({
      state: 'in_stock',
      label: 'In stock',
    });
  });

  it("maps 'limited' to Limited stock (known buyable)", () => {
    expect(stockStateForAvailability('limited')).toEqual({
      state: 'in_stock',
      label: 'Limited stock',
    });
  });

  it("maps 'out_of_stock' to Out of stock", () => {
    expect(stockStateForAvailability('out_of_stock')).toEqual({
      state: 'out_of_stock',
      label: 'Out of stock',
    });
  });

  it("maps 'preorder' to Pre-order (not in stock, not unknown-stock)", () => {
    expect(stockStateForAvailability('preorder')).toEqual({
      state: 'unknown',
      label: 'Pre-order',
    });
  });

  it("maps 'unknown', null, blank and garbage to Stock unknown — never guessed", () => {
    for (const value of ['unknown', null, undefined, '', '   ', 'in-stock', 'yes']) {
      expect(stockStateForAvailability(value)).toEqual({
        state: 'unknown',
        label: 'Stock unknown',
      });
    }
  });

  it('is case-insensitive', () => {
    expect(stockStateForAvailability('IN_STOCK').label).toBe('In stock');
    expect(stockStateForAvailability('Unknown').label).toBe('Stock unknown');
  });
});

describe('isKnownBuyable', () => {
  it('is true only for in_stock and limited', () => {
    expect(isKnownBuyable('in_stock')).toBe(true);
    expect(isKnownBuyable('limited')).toBe(true);
    expect(isKnownBuyable('out_of_stock')).toBe(false);
    expect(isKnownBuyable('preorder')).toBe(false);
    expect(isKnownBuyable('unknown')).toBe(false);
    expect(isKnownBuyable(null)).toBe(false);
  });
});

describe('aggregateStockLabel', () => {
  it("is 'In Stock' when any listing is known buyable", () => {
    expect(aggregateStockLabel(['out_of_stock', 'in_stock'])).toBe('In Stock');
    expect(aggregateStockLabel(['limited'])).toBe('In Stock');
  });

  it("is 'Stock unknown' when no listing is buyable but some stock is unobserved", () => {
    expect(aggregateStockLabel(['unknown'])).toBe('Stock unknown');
    expect(aggregateStockLabel(['out_of_stock', 'unknown'])).toBe('Stock unknown');
    expect(aggregateStockLabel(['preorder'])).toBe('Stock unknown');
    expect(aggregateStockLabel([null])).toBe('Stock unknown');
  });

  it("is 'Out of Stock' only when every listing is known out of stock", () => {
    expect(aggregateStockLabel(['out_of_stock'])).toBe('Out of Stock');
    expect(aggregateStockLabel(['out_of_stock', 'out_of_stock'])).toBe('Out of Stock');
    expect(aggregateStockLabel([])).toBe('Out of Stock');
  });
});

describe('stockBadgeForAvailabilities', () => {
  it('pairs the label with a neutral variant for unknown stock', () => {
    expect(stockBadgeForAvailabilities(['unknown'])).toEqual({
      label: 'Stock unknown',
      variant: 'secondary',
    });
    expect(stockBadgeForAvailabilities(['in_stock'])).toEqual({
      label: 'In Stock',
      variant: 'default',
    });
    expect(stockBadgeForAvailabilities(['out_of_stock'])).toEqual({
      label: 'Out of Stock',
      variant: 'destructive',
    });
  });
});

describe('M-61 wiring — the surfaces use availability, not the boolean', () => {
  it('product-detail derives stock from availability (table, badge, opportunity)', () => {
    const src = repoFile('components/products/product-detail-client.tsx');
    expect(src).toContain('stockStateForAvailability');
    expect(src).toContain('isKnownBuyable');
    // The old OR that let in_stock: true defeat an 'unknown'
    // availability must be gone from the stock derivations.
    expect(src).not.toContain(
      'listing.inStock || listing.availability'
    );
    expect(src).not.toContain(
      'm.inStock || m.availability'
    );
  });

  it('compare badges use the three-state aggregate', () => {
    const src = repoFile('app/compare/page.tsx');
    expect(src).toContain('stockBadgeForAvailabilities');
    expect(src).not.toContain(
      "r.availability === 'in_stock') ? 'In Stock' : 'Out of Stock'"
    );
  });
});
