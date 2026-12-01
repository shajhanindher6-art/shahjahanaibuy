/**
 * Phase 5.5 Task A — demo-deal expiry filter regression tests.
 *
 * The leak (Phase 5.4): `getDeals` had NO expiry filter, so the six
 * demo deals (all expiring 2026-11-30T09:47:27Z) would keep serving
 * as live offers on product pages, both public deals APIs, and the
 * hotspots count after expiry. These tests lock the fix:
 *
 * - `getDeals` active listings return only deals whose own `end_at`
 *   is strictly after now (DB-level `.gt('end_at', now)` + the
 *   in-memory `isDealExpired` fail-safe).
 * - Boundary (decided): end_at == now counts as EXPIRED.
 * - Missing/unparseable end_at counts as EXPIRED (fail-safe: the
 *   column is NOT NULL in migration 005, so a missing end means
 *   corrupt data — never served as a live offer).
 * - Hotspots keep historical start events but split them into
 *   `activeDeals` vs `expiredDeals` — history is never presented
 *   as a live offer.
 * - The only cached deals surface (`getCachedRankedDeals`, 60s
 *   fresh / 300s stale) serves an expired deal at most until its
 *   stale window ends, then drops it.
 *
 * Overnight B1 (24 Nov 2026) — the cached ranked-deals path had
 * NO expiry filter (C1): deal_rankings rows outlive their deals,
 * scoreDeal paid expired deals the +20 flash bonus, and expired
 * deals could be featured. This file now also pins: the cached
 * path drops expired rows after hydration and before scoring
 * (C1), scoreDeal never flashes or features an expired deal (C1),
 * getCashbackOffers filters `.gt('end_at', now)` + the in-memory
 * fail-safe (H3), the fresh path uses `.gt` so end == now is
 * expired (L1), and generateFreshRankings prunes the deal's old
 * ranking rows before inserting the fresh one (M8).
 *
 * Stub Supabase client: filters are applied lazily at resolution
 * (filters → order → limit), matching PostgREST semantics where
 * chain order does not matter; `gt`/`gte` treat a null/undefined
 * value as "predicate false", as Postgres does.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import type { AnySupabaseClient } from '@/lib/supabase/types';
import { getCashbackOffers, getDeals, isDealExpired } from '@/services/commerce';
import { getCachedRankedDeals, getRankedDeals, scoreDeal } from '@/services/ai-deals';
import type { Deal } from '@/types/catalog';
import type { DealDiscountValidation } from '@/services/deal-validation';
import { buildDealHotspots } from '@/services/deal-hotspots';

type Row = Record<string, unknown>;

interface FilterCall {
  table: string;
  op: string;
  col: string;
  val: unknown;
}

// The stub factory lives in vi.hoisted: the deal-hotspots route
// mock below references it, and mock factories may only touch
// hoisted values.
const { createStubSupabase } = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  interface FilterCall {
    table: string;
    op: string;
    col: string;
    val: unknown;
  }
  function createStubSupabase(
    tables: Record<string, Row[]>,
    calls: FilterCall[] = [],
    opts: { applyGt?: boolean } = {}
  ): unknown {
    const applyGt = opts.applyGt ?? true;
    const query = (table: string) => {
      const source = [...(tables[table] ?? [])];
      const filters: Array<(r: Row) => boolean> = [];
      let orderBy: { col: string; asc: boolean } | null = null;
      let limitN: number | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- intentional: hand-rolled recursive PostgREST chain mock; per-file method set has no shared type
      const builder: any = {
        select() {
          return builder;
        },
        eq(col: string, val: unknown) {
          calls.push({ table, op: 'eq', col, val });
          filters.push((r) => r[col] === val);
          return builder;
        },
        neq(col: string, val: unknown) {
          calls.push({ table, op: 'neq', col, val });
          filters.push((r) => r[col] !== val);
          return builder;
        },
        gt(col: string, val: unknown) {
          calls.push({ table, op: 'gt', col, val });
          if (!applyGt) return builder;
          // Postgres: a NULL comparison is not true — the row is out.
          filters.push(
            (r) =>
              r[col] !== null && r[col] !== undefined && String(r[col]) > String(val)
          );
          return builder;
        },
        gte(col: string, val: unknown) {
          calls.push({ table, op: 'gte', col, val });
          filters.push(
            (r) =>
              r[col] !== null && r[col] !== undefined && String(r[col]) >= String(val)
          );
          return builder;
        },
        lt(col: string, val: unknown) {
          calls.push({ table, op: 'lt', col, val });
          filters.push(
            (r) =>
              r[col] !== null && r[col] !== undefined && String(r[col]) < String(val)
          );
          return builder;
        },
        in(col: string, vals: unknown[]) {
          calls.push({ table, op: 'in', col, val: vals });
          filters.push((r) => vals.includes(r[col]));
          return builder;
        },
        is(col: string, val: unknown) {
          calls.push({ table, op: 'is', col, val });
          filters.push((r) =>
            val === null ? r[col] === null || r[col] === undefined : r[col] === val
          );
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orderBy = { col, asc: opts?.ascending !== false };
          return builder;
        },
        limit(n: number) {
          limitN = n;
          return builder;
        },
        maybeSingle() {
          return Promise.resolve({ data: resolveRows()[0] ?? null, error: null });
        },
        insert(row?: Row) {
          // Overnight B1 (M8) — record the insert so tests can
          // assert a fresh ranking row followed its prune.
          calls.push({ table, op: 'insert', col: '', val: row ?? null });
          return Promise.resolve({ data: null, error: null });
        },
        delete() {
          // Overnight B1 (M8) — the prune delete: the follow-up
          // eq() removes matching rows from the underlying table
          // (not the per-query copy) so tests can observe the
          // prune, and records the call like any other filter.
          return {
            eq(col: string, val: unknown) {
              calls.push({ table, op: 'delete', col, val });
              const arr = tables[table];
              if (Array.isArray(arr)) {
                for (let i = arr.length - 1; i >= 0; i--) {
                  if (arr[i][col] === val) arr.splice(i, 1);
                }
              }
              return Promise.resolve({ data: null, error: null });
            },
          };
        },
        then(
          onFulfilled?: (value: { data: Row[]; error: null }) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) {
          return Promise.resolve({ data: resolveRows(), error: null }).then(
            onFulfilled,
            onRejected
          );
        },
      };
      function resolveRows(): Row[] {
        let rows = source.filter((r) => filters.every((f) => f(r)));
        if (orderBy) {
          const { col, asc } = orderBy;
          rows = [...rows].sort((a, b) => {
            const av = a[col];
            const bv = b[col];
            if (av === bv) return 0;
            if (av === null || av === undefined) return 1;
            if (bv === null || bv === undefined) return -1;
            return asc
              ? String(av).localeCompare(String(bv))
              : String(bv).localeCompare(String(av));
          });
        }
        if (limitN !== undefined) rows = rows.slice(0, limitN);
        return rows;
      }
      return builder;
    };
    return { from: (table: string) => query(table) };
  }
  return { createStubSupabase };
});

const stubClient = (tables: Record<string, Row[]>, calls: FilterCall[] = []) =>
  createStubSupabase(tables, calls) as unknown as AnySupabaseClient;

function dealRow(overrides: Partial<Row> = {}): Row {
  return {
    id: 'd-1',
    product_id: 'p-1',
    merchant_id: 'm-amazon',
    title: '10% off Widget',
    description: 'Demo launch deal',
    deal_type: 'seasonal',
    discount_type: 'percentage',
    discount_value: 10,
    start_at: '2026-10-24T09:47:27.000Z',
    end_at: '2026-11-30T09:47:27.000Z',
    coupon_code: null,
    url: null,
    active: true,
    deleted_at: null,
    created_at: '2026-10-31T09:47:27.000Z',
    ...overrides,
  };
}

const isoHoursFromNow = (hours: number) =>
  new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();

// ---------------------------------------------------------------------------
// isDealExpired — the boundary + missing-expiry rules, as pure logic.
// ---------------------------------------------------------------------------

describe('isDealExpired — boundary and missing-expiry rules (Phase 5.5A)', () => {
  const nowMs = Date.parse('2026-11-23T12:00:00.000Z');

  it('a deal ending in the future is not expired', () => {
    expect(isDealExpired('2026-11-23T12:00:01.000Z', nowMs)).toBe(false);
    expect(isDealExpired('2027-01-01T00:00:00.000Z', nowMs)).toBe(false);
  });

  it('a deal that already ended is expired', () => {
    expect(isDealExpired('2026-11-23T11:59:59.999Z', nowMs)).toBe(true);
    expect(isDealExpired('2026-11-01T00:00:00.000Z', nowMs)).toBe(true);
  });

  it('BOUNDARY: end_at == now counts as expired (the window ends at end_at)', () => {
    expect(isDealExpired('2026-11-23T12:00:00.000Z', nowMs)).toBe(true);
    // …while one millisecond later is still live.
    expect(isDealExpired('2026-11-23T12:00:00.001Z', nowMs)).toBe(false);
  });

  it('missing, null, or unparseable end_at counts as expired (fail-safe, never silently live)', () => {
    expect(isDealExpired(undefined, nowMs)).toBe(true);
    expect(isDealExpired(null, nowMs)).toBe(true);
    expect(isDealExpired('', nowMs)).toBe(true);
    expect(isDealExpired('not-a-date', nowMs)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// getDeals — the fix itself.
// ---------------------------------------------------------------------------

describe('getDeals — expiry filter (Phase 5.5A)', () => {
  it('active deal passes; expired deal is excluded', async () => {
    const calls: FilterCall[] = [];
    const supabase = stubClient(
      {
        deals: [
          dealRow({ id: 'd-live', end_at: isoHoursFromNow(24) }),
          dealRow({ id: 'd-expired', end_at: isoHoursFromNow(-24) }),
        ],
      },
      calls
    );
    const deals = await getDeals(supabase, { active: true });
    expect(deals.map((d) => d.id)).toEqual(['d-live']);
    // The DB-level filter is applied, generic on end_at — never a
    // hardcoded date.
    const gt = calls.find((c) => c.table === 'deals' && c.op === 'gt' && c.col === 'end_at');
    expect(gt).toBeDefined();
    expect(typeof gt?.val).toBe('string');
  });

  it('a deal missing its end (null / garbage) is excluded, never silently live', async () => {
    const supabase = stubClient({
      deals: [
        dealRow({ id: 'd-no-end', end_at: null }),
        dealRow({ id: 'd-garbage-end', end_at: 'not-a-date' }),
        dealRow({ id: 'd-live', end_at: isoHoursFromNow(24) }),
      ],
    });
    const deals = await getDeals(supabase, { active: true });
    expect(deals.map((d) => d.id)).toEqual(['d-live']);
  });

  it('BOUNDARY: a deal ending exactly now is excluded; one ending 1ms later passes', async () => {
    vi.useFakeTimers();
    try {
      const frozen = new Date('2026-11-23T12:00:00.000Z');
      vi.setSystemTime(frozen);
      const supabase = stubClient({
        deals: [
          dealRow({ id: 'd-at-now', end_at: '2026-11-23T12:00:00.000Z' }),
          dealRow({ id: 'd-1ms-later', end_at: '2026-11-23T12:00:00.001Z' }),
        ],
      });
      const deals = await getDeals(supabase, { active: true });
      expect(deals.map((d) => d.id)).toEqual(['d-1ms-later']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the six demo deals flip from live to expired at 2026-11-30T09:47:27Z', async () => {
    const demoTitles = [
      'MacBook Air 13 — 10% off',
      'Dell XPS 13 — 15% off',
      'Sony WH-1000XM5 — 20% off',
      'Galaxy S24 Ultra — 12% off',
      'Canon EOS R10 — 10% off',
      'Bose QuietComfort Ultra — 15% off',
    ];
    const rows = demoTitles.map((title, i) =>
      dealRow({ id: `demo-${i}`, title, end_at: '2026-11-30T09:47:27.047565Z' })
    );
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-29T12:00:00.000Z'));
      const before = await getDeals(stubClient({ deals: rows }), {
        active: true,
      });
      expect(before).toHaveLength(6);
      vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
      const after = await getDeals(stubClient({ deals: rows }), {
        active: true,
      });
      expect(after).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('includeExpired: true returns expired deals as stored (history read, not a live offer)', async () => {
    const calls: FilterCall[] = [];
    const supabase = stubClient(
      {
        deals: [
          dealRow({ id: 'd-live', end_at: isoHoursFromNow(24) }),
          dealRow({ id: 'd-expired', end_at: isoHoursFromNow(-24) }),
        ],
      },
      calls
    );
    const deals = await getDeals(supabase, { active: true, includeExpired: true });
    expect(deals.map((d) => d.id).sort()).toEqual(['d-expired', 'd-live']);
    // The history read opts OUT of the DB-level expiry filter.
    expect(
      calls.some((c) => c.table === 'deals' && c.op === 'gt' && c.col === 'end_at')
    ).toBe(false);
  });

  it('inactive listings return rows as stored (they are not live offers)', async () => {
    const supabase = stubClient({
      deals: [
        dealRow({ id: 'd-inactive-expired', active: false, end_at: isoHoursFromNow(-24) }),
        dealRow({ id: 'd-inactive-live', active: false, end_at: isoHoursFromNow(24) }),
      ],
    });
    const deals = await getDeals(supabase, { active: false });
    expect(deals.map((d) => d.id).sort()).toEqual([
      'd-inactive-expired',
      'd-inactive-live',
    ]);
  });

  it('product-page shape: productId scoping keeps only that product’s live deals', async () => {
    const supabase = stubClient({
      deals: [
        dealRow({ id: 'd-a-live', product_id: 'p-a', end_at: isoHoursFromNow(24) }),
        dealRow({ id: 'd-a-expired', product_id: 'p-a', end_at: isoHoursFromNow(-24) }),
        dealRow({ id: 'd-b-live', product_id: 'p-b', end_at: isoHoursFromNow(24) }),
      ],
    });
    // Same options the product deals API passes.
    const deals = await getDeals(supabase, {
      productId: 'p-a',
      active: true,
      limit: 50,
    });
    expect(deals.map((d) => d.id)).toEqual(['d-a-live']);
  });

  it('public-deals-API shape: active:true + limit returns only live deals', async () => {
    const supabase = stubClient({
      deals: [
        dealRow({ id: 'd-live', end_at: isoHoursFromNow(24) }),
        dealRow({ id: 'd-expired', end_at: isoHoursFromNow(-1) }),
      ],
    });
    const deals = await getDeals(supabase, { active: true, limit: 20 });
    expect(deals.map((d) => d.id)).toEqual(['d-live']);
  });

  it('upcoming deals keep working: a future-start deal with a future end passes; a corrupt one (end already past) does not', async () => {
    const supabase = stubClient({
      deals: [
        dealRow({
          id: 'd-upcoming',
          start_at: isoHoursFromNow(48),
          end_at: isoHoursFromNow(72),
        }),
        dealRow({
          id: 'd-upcoming-corrupt',
          start_at: isoHoursFromNow(48),
          end_at: isoHoursFromNow(-1),
        }),
      ],
    });
    const deals = await getDeals(supabase, { active: true, upcoming: true });
    expect(deals.map((d) => d.id)).toEqual(['d-upcoming']);
  });

  it('the in-memory fail-safe holds even when the DB-level filter does nothing', async () => {
    // A client whose `gt` is a no-op (stale mock, driver drift):
    // the DB filter records the call but filters nothing, so the
    // in-memory `isDealExpired` check is the only line of defence
    // — and the expired deal still never comes back.
    const supabase = createStubSupabase(
      {
        deals: [
          dealRow({ id: 'd-expired', end_at: isoHoursFromNow(-24) }),
          dealRow({ id: 'd-live', end_at: isoHoursFromNow(24) }),
        ],
      },
      [],
      { applyGt: false }
    ) as unknown as AnySupabaseClient;
    const deals = await getDeals(supabase, { active: true });
    expect(deals.map((d) => d.id)).toEqual(['d-live']);
  });
});

// ---------------------------------------------------------------------------
// buildDealHotspots — historical events vs active offers.
// ---------------------------------------------------------------------------

describe('buildDealHotspots — historical vs active split (Phase 5.5A)', () => {
  const now = new Date('2026-11-23T12:00:00.000Z');

  it('before the demo expiry, both start events are historical AND still active', () => {
    const result = buildDealHotspots({
      drops: [],
      deals: [
        { date: '2026-10-24T08:00:00Z', dealId: 'demo-1', endAt: '2026-11-30T09:47:27Z' },
        { date: '2026-11-20T08:00:00Z', dealId: 'live-1', endAt: '2027-01-01T00:00:00Z' },
      ],
      historyStart: '2026-10-24T00:00:00Z',
      historyEnd: '2026-11-23T00:00:00Z',
      now,
    });
    // History records both start events …
    expect(result.totalDeals).toBe(2);
    expect(result.months.flatMap((m) => m.days).map((d) => d.deals)).toEqual([1, 1]);
    // … and at 23 Nov neither window has ended yet.
    expect(result.activeDeals).toBe(2);
    expect(result.expiredDeals).toBe(0);
  });

  it('after the demo expiry, the same events are historical only: totalDeals unchanged, activeDeals drops', () => {
    const result = buildDealHotspots({
      drops: [],
      deals: [
        { date: '2026-10-24T08:00:00Z', dealId: 'demo-1', endAt: '2026-11-30T09:47:27Z' },
        { date: '2026-10-24T08:00:00Z', dealId: 'demo-2', endAt: '2026-11-30T09:47:27Z' },
        { date: '2026-11-20T08:00:00Z', dealId: 'live-1', endAt: '2027-01-01T00:00:00Z' },
      ],
      historyStart: '2026-10-24T00:00:00Z',
      historyEnd: '2026-12-01T00:00:00Z',
      now: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(result.totalDeals).toBe(3);
    expect(result.activeDeals).toBe(1);
    expect(result.expiredDeals).toBe(2);
  });

  it('an event with a missing or unparseable end counts in history but in neither liveness bucket', () => {
    const result = buildDealHotspots({
      drops: [],
      deals: [
        { date: '2026-11-20T08:00:00Z', dealId: 'unknown-1', endAt: null },
        { date: '2026-11-20T08:00:00Z', dealId: 'unknown-2', endAt: 'garbage' },
        { date: '2026-11-20T08:00:00Z', dealId: 'live-1', endAt: '2027-01-01T00:00:00Z' },
      ],
      historyStart: '2026-11-01T00:00:00Z',
      historyEnd: '2026-11-23T00:00:00Z',
      now,
    });
    expect(result.totalDeals).toBe(3);
    expect(result.activeDeals).toBe(1);
    expect(result.expiredDeals).toBe(0);
  });

  it('boundary: end_at == now counts as expired in the hotspot split too', () => {
    const result = buildDealHotspots({
      drops: [],
      deals: [
        { date: '2026-11-23T08:00:00Z', dealId: 'at-now', endAt: '2026-11-23T12:00:00.000Z' },
      ],
      historyStart: '2026-11-01T00:00:00Z',
      historyEnd: '2026-11-23T00:00:00Z',
      now,
    });
    expect(result.totalDeals).toBe(1);
    expect(result.activeDeals).toBe(0);
    expect(result.expiredDeals).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/deal-hotspots — the route: history kept, liveness split.
// ---------------------------------------------------------------------------

const routeFakeDb = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  calls: [] as Array<{ table: string; op: string; col: string; val: unknown }>,
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: () =>
    createStubSupabase(routeFakeDb.tables, routeFakeDb.calls),
}));

vi.mock('@/lib/api/middleware', () => ({
  logApiRequest: () => undefined,
  rateLimitResponse: async () => null,
  getClientIp: () => '127.0.0.1',
}));

vi.mock('@/lib/api/error-logging', () => ({
  logApiError: () => undefined,
}));

// Imported after the mocks so the route uses the fake clients.
import { GET as hotspotsGET } from '@/app/api/v1/deal-hotspots/route';

describe('GET /api/v1/deal-hotspots — expired deals stay historical, never live (Phase 5.5A)', () => {
  beforeEach(() => {
    routeFakeDb.tables = {
      price_history: [
        { product_id: 'p-1', price: 1000, recorded_at: '2026-11-20T10:00:00.000Z' },
        { product_id: 'p-1', price: 900, recorded_at: '2026-11-21T10:00:00.000Z' },
      ],
      deals: [
        dealRow({
          id: 'd-live',
          title: 'Live deal',
          start_at: '2026-11-20T08:00:00.000Z',
          end_at: isoHoursFromNow(24 * 30),
        }),
        dealRow({
          id: 'd-expired',
          title: 'Expired demo deal',
          start_at: '2026-10-24T08:00:00.000Z',
          end_at: isoHoursFromNow(-24),
        }),
        dealRow({
          id: 'd-inactive-expired',
          title: 'Inactive expired deal',
          active: false,
          start_at: '2026-10-25T08:00:00.000Z',
          end_at: isoHoursFromNow(-48),
        }),
      ],
    };
    routeFakeDb.calls = [];
  });

  it('keeps all three start events in totalDeals but counts only the live one as active', async () => {
    const res = await hotspotsGET(
      new NextRequest('http://localhost/api/v1/deal-hotspots')
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.totalDeals).toBe(3);
    expect(body.data.activeDeals).toBe(1);
    expect(body.data.expiredDeals).toBe(2);
    // The start cells are still there — history is preserved.
    expect(
      body.data.months.flatMap((m: { days: Array<{ deals: number }> }) =>
        m.days.map((d) => d.deals)
      )
    ).toContain(1);
    // And the hotspot reads opted OUT of the getDeals expiry
    // filter (history), so no end_at gt was applied on deals.
    expect(
      routeFakeDb.calls.some(
        (c) => c.table === 'deals' && c.op === 'gt' && c.col === 'end_at'
      )
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// getCachedRankedDeals — cached response crossing the expiry boundary.
// ---------------------------------------------------------------------------

describe('getCachedRankedDeals — cache crossing the expiry boundary (Phase 5.5A)', () => {
  const T0 = new Date('2026-11-23T12:00:00.000Z');

  function rankedTables(endAt: string): Record<string, Row[]> {
    return {
      deal_rankings: [],
      deals: [
        dealRow({
          id: 'd-cache',
          product_id: 'p-cache',
          merchant_id: null,
          title: '20% off Cache Widget',
          start_at: '2026-11-01T00:00:00.000Z',
          end_at: endAt,
        }),
      ],
      products: [
        {
          id: 'p-cache',
          name: 'Cache Widget',
          slug: 'cache-widget',
          description: 'A test product.',
          brand: 'Acme',
          category: 'Gadgets',
          image_url: null,
          gtin: null,
          confidence_score: 80,
          data_freshness: '2026-11-02T00:00:00.000Z',
          created_at: '2026-11-01T00:00:00.000Z',
          updated_at: '2026-11-01T00:00:00.000Z',
          deleted_at: null,
        },
      ],
      price_history: [
        { product_id: 'p-cache', price: 999, recorded_at: '2026-11-05T00:00:00.000Z' },
        { product_id: 'p-cache', price: 999, recorded_at: '2026-11-02T00:00:00.000Z' },
      ],
    };
  }

  it('serves the deal stale for at most the 300s stale window, then drops it once expired', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(T0);
      // Unique limit so this cache key cannot collide with any
      // other test's ranked-deals entry.
      const opts = { limit: 13 };
      const first = await getCachedRankedDeals(
        stubClient(rankedTables('2026-11-23T12:02:00.000Z')),
        opts
      );
      expect(first.deals).toHaveLength(1);
      expect(first.deals[0].dealId).toBe('d-cache');

      // +180s: past end_at (12:02) AND past the 60s fresh window,
      // but inside the 300s stale window — the documented
      // tolerance: the stale entry is still served once.
      vi.setSystemTime(new Date(T0.getTime() + 180_000));
      const stale = await getCachedRankedDeals(
        stubClient(rankedTables('2026-11-23T12:02:00.000Z')),
        opts
      );
      expect(stale.deals).toHaveLength(1);
      // Let the background refresh (triggered by the stale serve)
      // finish: it re-runs the filtered query and caches empty.
      await vi.advanceTimersByTimeAsync(50);

      // +400s: past the refreshed entry's fresh window and past
      // the deal's end — the expired deal is gone for good.
      vi.setSystemTime(new Date(T0.getTime() + 400_000));
      const after = await getCachedRankedDeals(
        stubClient(rankedTables('2026-11-23T12:02:00.000Z')),
        opts
      );
      expect(after.deals).toHaveLength(0);
      expect(after.total).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the ranked path itself stays expiry-filtered (smart-deals upstream): an already-expired deal never ranks', async () => {
    const result = await getCachedRankedDeals(
      stubClient(rankedTables('2026-11-01T00:00:00.000Z')),
      { limit: 14 }
    );
    expect(result.deals).toEqual([]);
    expect(result.total).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Overnight B1 (C1) — scoreDeal: expired deals earn no flash bonus
// and are never featured.
// ---------------------------------------------------------------------------
//
// Score arithmetic pinned here (validated discount, price at its
// recorded low): base 50 + 20% x 0.5 (+10) + $30 value (+15) +
// value term (+10) = 85 without flash; +20 flash = 105, clamped
// to 100. So an expired deal must score exactly 85 (not 100 —
// that would prove the flash bonus leaked in) and must not be
// featured even though 85 >= 75 with a validated discount.

function scoreDealInput(overrides: Partial<Deal> = {}): Deal {
  return {
    id: 'd-score',
    productId: 'p-score',
    merchantId: 'm-amazon',
    title: '30% off Score Widget',
    description: null,
    dealType: 'general',
    discountType: 'percentage',
    discountValue: 30,
    startAt: '2026-11-01T00:00:00.000Z',
    endAt: '2026-11-23T14:00:00.000Z',
    couponCode: null,
    url: null,
    active: true,
    ...overrides,
  };
}

const VALIDATED: DealDiscountValidation = {
  status: 'validated',
  reason: 'Discount matches recorded history.',
  historyPoints: 5,
  inflationVerdict: 'no_pattern',
  lowest90d: 100,
  lowest90dReady: true,
  effectivePrice: 70,
};

describe('scoreDeal — expired deals earn no flash bonus and are never featured (Overnight B1/C1)', () => {
  const now = new Date('2026-11-23T12:00:00.000Z');
  const value = { currentPrice: 100, lowestPrice: 100 };

  it('an expired deal scores WITHOUT the +20 flash bonus (85, not 100)', () => {
    const result = scoreDeal(
      scoreDealInput({ endAt: '2026-11-23T11:00:00.000Z' }),
      null,
      20,
      now,
      value,
      VALIDATED
    );
    expect(result.aiScore).toBe(85);
  });

  it('an expired deal is NEVER featured, however high it scores (85 >= 75 + validated)', () => {
    const result = scoreDeal(
      scoreDealInput({ endAt: '2026-11-23T11:00:00.000Z' }),
      null,
      20,
      now,
      value,
      VALIDATED
    );
    expect(result.aiScore).toBeGreaterThanOrEqual(75);
    expect(result.isFeatured).toBe(false);
  });

  it('a live deal ending within 24h still earns the flash bonus and can be featured', () => {
    const result = scoreDeal(
      scoreDealInput({ endAt: '2026-11-23T14:00:00.000Z' }),
      null,
      20,
      now,
      value,
      VALIDATED
    );
    expect(result.aiScore).toBe(100);
    expect(result.isFeatured).toBe(true);
  });

  it('a live deal ending more than 24h out earns no flash bonus but can still be featured', () => {
    const result = scoreDeal(
      scoreDealInput({ endAt: '2026-11-24T18:00:00.000Z' }),
      null,
      20,
      now,
      value,
      VALIDATED
    );
    expect(result.aiScore).toBe(85);
    expect(result.isFeatured).toBe(true);
  });

  it('BOUNDARY: a deal ending exactly now is expired — no flash bonus, never featured', () => {
    const result = scoreDeal(
      scoreDealInput({ endAt: '2026-11-23T12:00:00.000Z' }),
      null,
      20,
      now,
      value,
      VALIDATED
    );
    expect(result.aiScore).toBe(85);
    expect(result.isFeatured).toBe(false);
  });

  it('a deal with a missing end is expired — no flash bonus, never featured', () => {
    const result = scoreDeal(
      scoreDealInput({ endAt: '' }),
      null,
      20,
      now,
      value,
      VALIDATED
    );
    expect(result.aiScore).toBe(85);
    expect(result.isFeatured).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Overnight B1 (C1) — getRankedDeals cached path: expired ranking
// rows are dropped after hydration, before scoring.
// ---------------------------------------------------------------------------

function productRow(id: string, name: string, slug: string): Row {
  return {
    id,
    name,
    slug,
    description: 'A test product.',
    brand: 'Acme',
    category: 'Gadgets',
    image_url: null,
    gtin: null,
    confidence_score: 80,
    data_freshness: '2026-11-02T00:00:00.000Z',
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-01T00:00:00.000Z',
    deleted_at: null,
  };
}

function cachedTables(): Record<string, Row[]> {
  return {
    deal_rankings: [
      {
        id: 'r-live',
        deal_id: 'd-live',
        product_id: 'p-live',
        deal_type: 'general',
        ai_score: 80,
        discount_percentage: 10,
        savings_amount: 0,
        is_featured: false,
        ranked_at: '2026-11-23T10:00:00.000Z',
      },
      {
        id: 'r-expired',
        deal_id: 'd-expired',
        product_id: 'p-expired',
        deal_type: 'flash',
        ai_score: 95,
        discount_percentage: 20,
        savings_amount: 0,
        is_featured: true,
        ranked_at: '2026-11-23T11:00:00.000Z',
      },
    ],
    deals: [
      dealRow({
        id: 'd-live',
        product_id: 'p-live',
        title: '10% off Live Widget',
        end_at: isoHoursFromNow(72),
      }),
      dealRow({
        id: 'd-expired',
        product_id: 'p-expired',
        title: '20% off Expired Widget',
        end_at: isoHoursFromNow(-24),
      }),
    ],
    products: [
      productRow('p-live', 'Live Widget', 'live-widget'),
      productRow('p-expired', 'Expired Widget', 'expired-widget'),
    ],
    price_history: [
      { product_id: 'p-live', price: 999, recorded_at: '2026-11-05T00:00:00.000Z' },
      { product_id: 'p-live', price: 999, recorded_at: '2026-11-02T00:00:00.000Z' },
      { product_id: 'p-expired', price: 999, recorded_at: '2026-11-05T00:00:00.000Z' },
      { product_id: 'p-expired', price: 999, recorded_at: '2026-11-02T00:00:00.000Z' },
    ],
  };
}

describe('getRankedDeals — cached path drops expired rows (Overnight B1/C1)', () => {
  it('drops the expired ranking row even though it outscores the live one (95 > 80, stored featured)', async () => {
    const result = await getRankedDeals(stubClient(cachedTables()), { limit: 10 });
    expect(result.deals.map((d) => d.dealId)).toEqual(['d-live']);
    expect(result.total).toBe(1);
  });

  it('the expired row’s type does not survive as a category', async () => {
    const result = await getRankedDeals(stubClient(cachedTables()), { limit: 10 });
    expect(result.categories).toEqual(['general']);
  });

  it('a row with no deal row at all is kept (missing data, not a proven-expired deal)', async () => {
    const tables = cachedTables();
    // Ranking row pointing at a deal that no longer exists.
    tables.deal_rankings.push({
      id: 'r-ghost',
      deal_id: 'd-ghost',
      product_id: 'p-live',
      deal_type: 'general',
      ai_score: 10,
      discount_percentage: 5,
      savings_amount: 0,
      is_featured: false,
      ranked_at: '2026-11-23T09:00:00.000Z',
    });
    const result = await getRankedDeals(stubClient(tables), { limit: 10 });
    expect(result.deals.map((d) => d.dealId).sort()).toEqual(['d-ghost', 'd-live']);
  });
});

// ---------------------------------------------------------------------------
// Overnight B1 (H3) — getCashbackOffers: expiry filter.
// ---------------------------------------------------------------------------

function cashbackRow(overrides: Partial<Row> = {}): Row {
  return {
    id: 'cb-1',
    merchant_id: 'm-amazon',
    product_id: null,
    title: '5% back',
    description: 'Cashback offer',
    cashback_type: 'percentage',
    cashback_value: 5,
    max_cashback_amount: 50,
    start_at: '2026-11-01T00:00:00.000Z',
    end_at: '2027-01-01T00:00:00.000Z',
    terms_url: null,
    active: true,
    deleted_at: null,
    ...overrides,
  };
}

describe('getCashbackOffers — expiry filter (Overnight B1/H3)', () => {
  it('active offer passes; expired offer is excluded', async () => {
    const calls: FilterCall[] = [];
    const supabase = stubClient(
      {
        cashback_offers: [
          cashbackRow({ id: 'cb-live', end_at: isoHoursFromNow(24) }),
          cashbackRow({ id: 'cb-expired', end_at: isoHoursFromNow(-24) }),
        ],
      },
      calls
    );
    const offers = await getCashbackOffers(supabase, { active: true });
    expect(offers.map((o) => o.id)).toEqual(['cb-live']);
    // The DB-level filter is applied, generic on end_at — never a
    // hardcoded date.
    const gt = calls.find(
      (c) => c.table === 'cashback_offers' && c.op === 'gt' && c.col === 'end_at'
    );
    expect(gt).toBeDefined();
    expect(typeof gt?.val).toBe('string');
  });

  it('an offer missing its end (null / garbage) is excluded, never silently live', async () => {
    const supabase = stubClient({
      cashback_offers: [
        cashbackRow({ id: 'cb-no-end', end_at: null }),
        cashbackRow({ id: 'cb-garbage-end', end_at: 'not-a-date' }),
        cashbackRow({ id: 'cb-live', end_at: isoHoursFromNow(24) }),
      ],
    });
    const offers = await getCashbackOffers(supabase, { active: true });
    expect(offers.map((o) => o.id)).toEqual(['cb-live']);
  });

  it('the in-memory fail-safe holds even when the DB-level filter does nothing', async () => {
    const supabase = createStubSupabase(
      {
        cashback_offers: [
          cashbackRow({ id: 'cb-expired', end_at: isoHoursFromNow(-24) }),
          cashbackRow({ id: 'cb-live', end_at: isoHoursFromNow(24) }),
        ],
      },
      [],
      { applyGt: false }
    ) as unknown as AnySupabaseClient;
    const offers = await getCashbackOffers(supabase, { active: true });
    expect(offers.map((o) => o.id)).toEqual(['cb-live']);
  });

  it('BOUNDARY: an offer ending exactly now is excluded; one ending 1ms later passes', async () => {
    vi.useFakeTimers();
    try {
      const frozen = new Date('2026-11-23T12:00:00.000Z');
      vi.setSystemTime(frozen);
      const supabase = stubClient({
        cashback_offers: [
          cashbackRow({ id: 'cb-at-now', end_at: '2026-11-23T12:00:00.000Z' }),
          cashbackRow({ id: 'cb-1ms-later', end_at: '2026-11-23T12:00:00.001Z' }),
        ],
      });
      const offers = await getCashbackOffers(supabase, { active: true });
      expect(offers.map((o) => o.id)).toEqual(['cb-1ms-later']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('inactive listings return rows as stored (they are not live offers)', async () => {
    const supabase = stubClient({
      cashback_offers: [
        cashbackRow({ id: 'cb-inactive-expired', active: false, end_at: isoHoursFromNow(-24) }),
        cashbackRow({ id: 'cb-inactive-live', active: false, end_at: isoHoursFromNow(24) }),
      ],
    });
    const offers = await getCashbackOffers(supabase, { active: false });
    expect(offers.map((o) => o.id).sort()).toEqual([
      'cb-inactive-expired',
      'cb-inactive-live',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Overnight B1 (L1 + M8) — fresh path: `.gt` boundary + prune on write.
// ---------------------------------------------------------------------------

describe('generateFreshRankings — gt boundary and ranking prune (Overnight B1/L1+M8)', () => {
  it('BOUNDARY (L1): a deal ending exactly now never ranks from the fresh path; one ending 1ms later does', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-23T12:00:00.000Z'));
      const tables: Record<string, Row[]> = {
        deal_rankings: [],
        deals: [
          dealRow({
            id: 'd-at-now',
            product_id: 'p-bound',
            merchant_id: null,
            title: 'Deal ending now',
            end_at: '2026-11-23T12:00:00.000Z',
          }),
          dealRow({
            id: 'd-1ms-later',
            product_id: 'p-bound',
            merchant_id: null,
            title: 'Deal ending 1ms later',
            end_at: '2026-11-23T12:00:00.001Z',
          }),
        ],
        products: [productRow('p-bound', 'Boundary Widget', 'boundary-widget')],
        price_history: [
          { product_id: 'p-bound', price: 999, recorded_at: '2026-11-05T00:00:00.000Z' },
          { product_id: 'p-bound', price: 999, recorded_at: '2026-11-02T00:00:00.000Z' },
        ],
      };
      const result = await getRankedDeals(stubClient(tables), { limit: 10 });
      expect(result.deals.map((d) => d.dealId)).toEqual(['d-1ms-later']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('M8: re-ranking a deal deletes its old ranking rows before inserting the fresh one', async () => {
    const calls: FilterCall[] = [];
    const tables: Record<string, Row[]> = {
      // One stale row for d-prune, ranked as 'flash' in an earlier run.
      deal_rankings: [
        {
          id: 'r-stale',
          deal_id: 'd-prune',
          product_id: 'p-prune',
          deal_type: 'flash',
          ai_score: 90,
          discount_percentage: 10,
          savings_amount: 0,
          is_featured: false,
          ranked_at: '2026-11-20T00:00:00.000Z',
        },
      ],
      deals: [
        dealRow({
          id: 'd-prune',
          product_id: 'p-prune',
          title: '10% off Prune Widget',
          coupon_code: 'PRUNE10',
          end_at: isoHoursFromNow(72),
        }),
      ],
      products: [productRow('p-prune', 'Prune Widget', 'prune-widget')],
      price_history: [
        { product_id: 'p-prune', price: 999, recorded_at: '2026-11-05T00:00:00.000Z' },
        { product_id: 'p-prune', price: 999, recorded_at: '2026-11-02T00:00:00.000Z' },
      ],
    };
    // dealType 'coupon' finds no ranking rows (the stale row is
    // 'flash'), so the fresh path runs and must prune first.
    const result = await getRankedDeals(stubClient(tables, calls), {
      dealType: 'coupon',
      limit: 10,
    });
    expect(result.deals.map((d) => d.dealId)).toEqual(['d-prune']);
    expect(result.deals[0].dealType).toBe('coupon');
    // The stale row is gone from the table …
    expect(tables.deal_rankings).toEqual([]);
    // … the prune ran before the insert …
    const prune = calls.find(
      (c) => c.table === 'deal_rankings' && c.op === 'delete' && c.col === 'deal_id'
    );
    expect(prune?.val).toBe('d-prune');
    const insert = calls.find(
      (c) =>
        c.table === 'deal_rankings' &&
        c.op === 'insert' &&
        (c.val as Row | null)?.deal_id === 'd-prune'
    );
    expect(insert).toBeDefined();
    const pruneIdx = calls.indexOf(prune as FilterCall);
    const insertIdx = calls.indexOf(insert as FilterCall);
    expect(pruneIdx).toBeLessThan(insertIdx);
  });
});
