/**
 * H-06 Task 5 — region arbitrage no-store regression test.
 *
 * The component (components/products/region-arbitrage-table.tsx,
 * Task 4 hardening) renders a null store URL as the non-interactive
 * text "No store in this region" instead of a fake `href="#"` link.
 * That branch is UNREACHABLE with real data: getStoresForCountry
 * always returns >= 1 store via its GLOBAL_STORES fallback. So
 * these tests mock `@/lib/stores` to return an empty list — the
 * only way to exercise the branch.
 *
 * Mocking precedent: tests/section18-phase2-api-security.test.ts
 * mocks '@/lib/stores' with the standard vitest `vi.mock` pattern;
 * no existing *component* test mocks a lib module, so this file
 * follows that same standard pattern. Rendering follows the repo's
 * component-test pattern (renderToStaticMarkup, as in
 * tests/amazon-tag-footer-disclosure.test.ts) — effects do not run
 * under static markup, so the component's /api/v1/fx-rates fetch
 * never fires.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RegionArbitrageTable } from '@/components/products/region-arbitrage-table';
import { REGIONS } from '@/lib/region';
import type { LocalStore } from '@/lib/stores';

// Country code → stores the mock returns for it. A code absent
// from the map has NO stores — the empty-list branch under test.
const mockStores = vi.hoisted(() => ({
  byCountry: new Map<string, LocalStore[]>(),
}));

vi.mock('@/lib/stores', () => ({
  getStoresForCountry: (countryCode: string | null | undefined) => {
    const stores = mockStores.byCountry.get((countryCode ?? '').toUpperCase()) ?? [];
    return { kind: stores.length > 0 ? 'local' : 'global', stores };
  },
  // Faithful copy of the real builder (template substitution only)
  // so the rendered link is a real search URL, not a placeholder.
  buildStoreSearchUrl: (store: LocalStore, productName: string) =>
    store.searchUrlTemplate
      .replaceAll('{q}', encodeURIComponent(productName))
      .replaceAll('{slug}', productName.trim().toLowerCase().replace(/\s+/g, '-')),
}));

const AMAZON_US: LocalStore = {
  name: 'Amazon',
  slug: 'amazon',
  countryCode: 'US',
  websiteUrl: 'https://www.amazon.com',
  searchUrlTemplate: 'https://www.amazon.com/s?k={q}',
};

function renderTable() {
  return renderToStaticMarkup(
    createElement(RegionArbitrageTable, {
      priceUsd: 999,
      productName: 'MacBook Air 13',
      visitorCountryCode: 'US',
      productSlug: 'macbook-air-13',
      affiliateEnabled: false,
    })
  );
}

function countOccurrences(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

beforeEach(() => {
  mockStores.byCountry.clear();
});

describe('region arbitrage table — no store in a region', () => {
  it('no stores anywhere: no href="#" and no anchor at all, every row shows the empty state', () => {
    const html = renderTable();
    // The Task 4 hardening: a missing store is never a fake link.
    expect(html).not.toContain('href="#"');
    expect(html).not.toContain('<a ');
    // Every compared region renders the non-interactive state.
    expect(countOccurrences(html, 'No store in this region')).toBe(REGIONS.length);
    // The table itself still renders (regions, prices, estimates).
    expect(html).toContain('Worldwide Price Comparison');
    expect(html).toContain('United States');
  });

  it('a region WITH a store renders a real link while the rest show the empty state', () => {
    mockStores.byCountry.set('US', [AMAZON_US]);
    const html = renderTable();
    expect(html).not.toContain('href="#"');
    // The US row links out to the store's real search page
    // (through the /go click beacon, never a '#' placeholder).
    expect(html).toContain('Search on Amazon');
    expect(html).toContain('/go?u=https%3A%2F%2Fwww.amazon.com%2Fs%3Fk%3D');
    // ...and the encoded product name travels in that link.
    expect(html).toContain('MacBook%2520Air%252013');
    // Every other region still shows the empty state.
    expect(countOccurrences(html, 'No store in this region')).toBe(REGIONS.length - 1);
    // Exactly one store link exists in the whole table.
    expect(countOccurrences(html, 'Search on Amazon')).toBe(1);
  });

  it('the store link is a real search URL, not a placeholder of any kind', () => {
    mockStores.byCountry.set('US', [AMAZON_US]);
    const html = renderTable();
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs).toHaveLength(1);
    expect(hrefs[0]).toMatch(/^\/go\?u=https%3A%2F%2Fwww\.amazon\.com%2Fs%3Fk%3D/);
    expect(hrefs[0]).not.toBe('#');
    expect(hrefs[0]).not.toContain('undefined');
  });
});
