/**
 * N-L-01 (Brief 1) — GET /api/v1/data/export includes the billing
 * sections: `subscriptions` (own row, migration 009) and
 * `billingHistory` (via the real getBillingHistory service,
 * migration 012, up to 50 rows).
 *
 * Only the Supabase boundary is faked (same convention as
 * tests/auth-instant-signup.test.ts): a thenable query builder
 * serving canned rows per table, plus auth.getUser for the real
 * requireVerifiedEmail middleware. rateLimitResponse is stubbed
 * to null (same pattern as tests/phase4-product-facets-route.test.ts).
 * The route and getBillingHistory run for real.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  user: {
    id: 'user-1',
    email_confirmed_at: '2026-11-27T00:00:00.000Z',
  } as { id: string; email_confirmed_at: string | null },
  rows: {} as Record<string, Row[]>,
  errorTables: new Set<string>(),
}));

type QueryResult = { data: Row[] | null; error: { message: string } | null };

function makeQuery(table: string) {
  const query = {
    select: () => query,
    eq: () => query,
    order: () => query,
    limit: () => query,
    in: () => query,
    then(
      onFulfilled: (value: QueryResult) => unknown,
      onRejected?: (reason: unknown) => unknown
    ) {
      try {
        const result: QueryResult = state.errorTables.has(table)
          ? { data: null, error: { message: `relation "${table}" does not exist` } }
          : { data: state.rows[table] ?? [], error: null };
        return Promise.resolve(result).then(onFulfilled, onRejected);
      } catch (err) {
        return Promise.reject(err).then(onFulfilled, onRejected);
      }
    },
  };
  return query;
}

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: state.user }, error: null }),
    },
    from: (table: string) => makeQuery(table),
  }),
}));

vi.mock('@/lib/api/middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/middleware')>();
  return { ...actual, rateLimitResponse: async () => null };
});

import { GET } from '@/app/api/v1/data/export/route';

function exportRequest() {
  return new NextRequest('http://localhost/api/v1/data/export');
}

type ExportSection = { count: number; rows: Row[] };

type ExportDocument = {
  format: string;
  version: number;
  userId: string;
  sections: Record<string, ExportSection>;
};

async function exportDocument(res: Response): Promise<ExportDocument> {
  const json = (await res.json()) as { success: boolean; data: ExportDocument };
  expect(json.success).toBe(true);
  return json.data;
}

describe('GET /api/v1/data/export — N-L-01 billing sections', () => {
  beforeEach(() => {
    state.user = { id: 'user-1', email_confirmed_at: '2026-11-27T00:00:00.000Z' };
    state.rows = {
      profiles: [
        { id: 'user-1', email: 'user@example.com', full_name: 'Test User' },
      ],
      subscriptions: [
        {
          id: 'sub-1',
          plan: 'premium',
          status: 'active',
          stripe_customer_id: 'cus_test123',
          stripe_subscription_id: 'sub_test123',
          stripe_price_id: 'price_test123',
          current_period_start: '2026-11-01T00:00:00.000Z',
          current_period_end: '2026-12-01T00:00:00.000Z',
          cancel_at_period_end: false,
          trial_end: null,
          created_at: '2026-11-01T00:00:00.000Z',
          updated_at: '2026-11-01T00:00:00.000Z',
        },
      ],
      billing_history: [
        {
          id: 'bh-1',
          user_id: 'user-1',
          stripe_invoice_id: 'in_test123',
          amount_paid: 999,
          currency: 'usd',
          status: 'paid',
          created_at: '2026-11-01T00:00:00.000Z',
        },
      ],
    };
    state.errorTables = new Set<string>();
  });

  it('includes subscriptions and billingHistory alongside the 10 original sections', async () => {
    const res = await GET(exportRequest());
    expect(res.status).toBe(200);
    const doc = await exportDocument(res);

    expect(doc.format).toBe('smartbuy-user-data-export');
    expect(doc.userId).toBe('user-1');
    expect(Object.keys(doc.sections)).toHaveLength(12);
    expect(Object.keys(doc.sections)).toEqual([
      'profile',
      'wishlists',
      'wishlistItems',
      'alerts',
      'buyList',
      'savings',
      'searchHistory',
      'referralLinks',
      'productViews',
      'userPreferences',
      'subscriptions',
      'billingHistory',
    ]);

    expect(doc.sections.subscriptions).toEqual({
      count: 1,
      rows: [expect.objectContaining({ plan: 'premium', status: 'active' })],
    });
    expect(doc.sections.billingHistory).toEqual({
      count: 1,
      rows: [
        expect.objectContaining({
          stripe_invoice_id: 'in_test123',
          amount_paid: 999,
          status: 'paid',
        }),
      ],
    });
  });

  it('returns an empty billingHistory section (not a failed export) when billing_history errors', async () => {
    state.errorTables.add('billing_history');

    const res = await GET(exportRequest());
    expect(res.status).toBe(200);
    const doc = await exportDocument(res);

    expect(doc.sections.billingHistory).toEqual({ count: 0, rows: [] });
    expect(doc.sections.subscriptions.count).toBe(1);
  });

  it('returns an empty subscriptions section (not a failed export) when subscriptions errors', async () => {
    state.errorTables.add('subscriptions');

    const res = await GET(exportRequest());
    expect(res.status).toBe(200);
    const doc = await exportDocument(res);

    expect(doc.sections.subscriptions).toEqual({ count: 0, rows: [] });
    expect(doc.sections.billingHistory.count).toBe(1);
  });
});
