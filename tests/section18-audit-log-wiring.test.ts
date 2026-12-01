/**
 * Section 18, items 14–15 — audit-log wiring + append-only.
 *
 * Item 14: every admin mutation calls `recordAdminAction` (mocked at
 * the services/admin boundary — no live DB). The helper itself never
 * throws (see the `recordAdminAction` describe block, which exercises
 * the REAL helper via importActual against a throwing client), so a
 * logging failure can never fail the admin action.
 * Item 15: migration 017 grants only INSERT on admin_audit_logs —
 * no UPDATE/DELETE policy (SQL-text assertion, the established
 * pattern for migration files here).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Phase 5.1: the five route modules are imported STATICALLY
// (WS3 pattern — see tests/section17-stage-c.test.ts:38). Each
// was a dynamic `await import(...)` inside its test, so the
// first test of each route paid the whole route-module transform
// + evaluation cost inside its 5 s budget and timed out under
// load ('record' took 6083 ms); the import promise then resolved
// AFTER the timeout and the leaked POST ran during the NEXT test,
// calling the audit spy a second time ('revoke' saw 2 calls
// instead of 1). Static imports move that cost into the collect
// phase, which has no per-test timeout. vi.mock() calls below
// are hoisted above these imports, so the mocks still apply
// exactly as before. Aliases keep the five modules distinct
// (four of them export POST).
import { POST as verifyMerchantPOST } from '@/app/api/v1/admin/merchants/[slug]/verify/route';
import { PATCH as moderateDealPATCH } from '@/app/api/v1/admin/community-deals/[id]/route';
import { POST as sendNewsletterPOST } from '@/app/api/v1/admin/newsletter/send/route';
import { POST as backfillPOST } from '@/app/api/v1/admin/visual-search-backfill/route';
import { POST as intakePOST } from '@/app/api/v1/admin/intake/route';

// Phase 5.1 (WS3): the two `recordAdminAction` tests loaded the
// REAL services/admin via `await vi.importActual(...)` inside
// the test — the same defect class (module transform inside the
// 5 s budget). The import is started here, at module scope, so
// its cost lands in the collect phase; the tests below only await
// the already-started promise. Same module, same mock bypass,
// no assertion change.
const adminActualPromise = vi.importActual<typeof import('@/services/admin')>(
  '@/services/admin'
);

const auditSpy = vi.hoisted(() =>
  vi.fn(
    async (
      _supabase: unknown,
      _adminId: string,
      _action: string,
      _targetType: string,
      _targetId: string | null,
      _details: Record<string, unknown> | null,
      _ip: string | null
    ) => undefined
  )
);

const loggerSpies = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

const newsletterStub = vi.hoisted(() => ({
  result: {
    ok: true,
    sent: 2,
    failed: 0,
    total: 2,
    skippedUnsubscribed: 0,
  } as Record<string, unknown>,
}));

const fakeDb = vi.hoisted(() => ({
  merchantRow: {
    id: 'm-1',
    name: 'Amazon',
    slug: 'amazon',
    website_url: 'https://amazon.com',
    return_window_days: 30,
    warranty_months: 12,
    reputation_score: 4.5,
    return_policy_url: 'https://amazon.com/returns',
    warranty_policy_url: null,
    policy_verified_at: null,
    policy_verified_by: null,
    is_verified_merchant: false,
    merchant_verified_at: null,
    merchant_verified_until: null,
  } as Record<string, unknown> | null,
  dealRow: {
    id: 'deal-1',
    user_id: 'user-1',
    author_name: 'Admin',
    product_id: null,
    product_name: 'Test Deal',
    merchant_id: null,
    merchant_name: null,
    price: 99,
    deal_text: 'Great deal',
    coupon_code: null,
    source_url: null,
    status: 'approved',
    is_verified: false,
    created_at: '2026-11-12T00:00:00.000Z',
  } as Record<string, unknown> | null,
  catalogRows: [
    {
      id: 'p-1',
      slug: 'acme-widget',
      name: 'Acme Widget',
      brand: 'Acme',
      description: 'A widget',
    },
    {
      id: 'p-9',
      slug: 'existing-product',
      name: 'Existing Product',
      brand: 'Acme',
      description: 'Already embedded',
    },
  ] as Array<Record<string, unknown>>,
  embeddedIds: ['p-9'] as string[],
  auditInserts: [] as Array<Record<string, unknown>>,
  auditInsertError: null as { message: string } | null,
  client: null as unknown,
}));

vi.mock('@/lib/api/middleware', () => ({
  logApiRequest: () => undefined,
  requireAdmin: async () => ({ userId: 'admin-1' }),
  rateLimitResponse: async () => null,
  getClientIp: () => '1.2.3.4',
}));

vi.mock('@/lib/supabase/service', () => ({
  createSupabaseServiceClient: () => fakeDb.client,
}));

vi.mock('@/lib/config/logger', () => ({
  logger: loggerSpies,
}));

vi.mock('@/services/admin', () => ({
  recordAdminAction: auditSpy,
}));

vi.mock('@/services/newsletter-send', () => ({
  sendNewsletterToSubscribers: async () => newsletterStub.result,
}));

vi.mock('@/services/visual-search', () => ({
  isVectorSearchConfigured: () => true,
  embedText: async () => ({ ok: true, value: [0.1, 0.2] }),
  productEmbeddingText: () => 'MacBook Air 13 Apple Light laptop',
}));

vi.mock('@/lib/price-accuracy', () => ({
  accuracyScore: () => ({
    score: null,
    sampleCount: 0,
    matchCount: 0,
    mismatchCount: 0,
    caution: false,
    insufficientSamples: true,
    status: 'insufficient',
  }),
  getAccuracySamples: async () => [],
}));

vi.mock('@/lib/merchant-trust', () => ({
  computeTrustGrade: () => ({
    grade: null,
    score: null,
    missing: ['returnWindowDays', 'warrantyMonths', 'reputationScore'],
    breakdown: null,
    reasons: ['Not enough data'],
  }),
}));

vi.mock('@/lib/verified-merchants', () => ({
  VERIFIED_MERCHANT_RECHECK_DAYS: 90,
  meetsVerifiedMerchantStandards: () => ({
    eligible: false,
    unmet: ['Price accuracy: no checkout audits recorded yet.'],
  }),
}));

function buildFakeService() {
  const makeBuilder = (table: string) => {
    const state: {
      inserted: Record<string, unknown> | null;
      updated: Record<string, unknown> | null;
      upserted: Record<string, unknown> | null;
    } = { inserted: null, updated: null, upserted: null };
    // Phase 4 (security, M1/M2): the fake records eq/ilike/is/
    // limit filters and APPLIES them to the products table, so
    // the dedupe legs (GTIN/slug/model/name) see the rows a real
    // PostgREST query would return — an unfiltered fake made
    // every dedupe leg match (or miss) vacuously.
    const eqFilters: Array<{ column: string; value: unknown }> = [];
    const ilikeFilters: Array<{ column: string; value: unknown }> = [];
    const isFilters: Array<{ column: string; value: unknown }> = [];
    let limitN: number | null = null;
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.eq = (column: string, value: unknown) => {
      eqFilters.push({ column, value });
      return chain;
    };
    chain.is = (column: string, value: unknown) => {
      isFilters.push({ column, value });
      return chain;
    };
    chain.order = () => chain;
    chain.limit = (n: number) => {
      limitN = n;
      return chain;
    };
    // Phase 3 (G8): the intake/backfill guards run findDuplicate
    // against this client; its fuzzy legs use ilike. The fake's
    // `then` still resolves the catalog rows, and the matcher
    // compares names — 'MacBook Air 13' shares no name tokens
    // with the Acme catalog rows, so no duplicate is reported.
    chain.ilike = (column: string, value: unknown) => {
      ilikeFilters.push({ column, value });
      return chain;
    };
    // Phase 4 (M1/M2): apply the recorded filters to a products
    // result set, PostgREST-style — eq is exact, is(null) matches
    // a missing/null value, ilike is a case-insensitive contains
    // on the needle with % stripped, limit caps the rows.
    const applyProductFilters = (rows: Array<Record<string, unknown>>) => {
      let out = rows.filter((row) => {
        for (const f of eqFilters) if (row[f.column] !== f.value) return false;
        for (const f of isFilters) {
          if (f.value === null) {
            if (row[f.column] != null) return false;
          } else if (row[f.column] !== f.value) return false;
        }
        for (const f of ilikeFilters) {
          const needle = String(f.value).replace(/%/g, '').toLowerCase();
          if (!String(row[f.column] ?? '').toLowerCase().includes(needle)) return false;
        }
        return true;
      });
      if (limitN !== null) out = out.slice(0, limitN);
      return out;
    };
    chain.insert = (payload: Record<string, unknown>) => {
      state.inserted = payload;
      return chain;
    };
    chain.update = (payload: Record<string, unknown>) => {
      state.updated = payload;
      return chain;
    };
    chain.upsert = (payload: Record<string, unknown>) => {
      state.upserted = payload;
      return chain;
    };
    chain.delete = () => chain;
    chain.maybeSingle = async () => {
      if (table === 'merchants') return { data: fakeDb.merchantRow, error: null };
      if (table === 'products') {
        // Phase 4 (M1/M2): maybeSingle honors the eq filters,
        // like PostgREST — the first matching row, or null.
        const rows = applyProductFilters(fakeDb.catalogRows);
        return { data: rows[0] ?? null, error: null };
      }
      return { data: null, error: null };
    };
    chain.single = async () => {
      if (state.inserted) {
        if (table === 'products') return { data: { id: 'p-1' }, error: null };
        if (table === 'admin_audit_logs') {
          return { data: null, error: fakeDb.auditInsertError };
        }
        return { data: null, error: null };
      }
      if (state.updated) {
        if (table === 'merchants') return { data: fakeDb.merchantRow, error: null };
        if (table === 'community_deals') return { data: fakeDb.dealRow, error: null };
        return { data: null, error: null };
      }
      return { data: null, error: null };
    };
    chain.then = (resolve: (v: unknown) => void) => {
      if (state.inserted) {
        if (table === 'admin_audit_logs') {
          if (fakeDb.auditInsertError) {
            resolve({ data: null, error: fakeDb.auditInsertError });
            return;
          }
          fakeDb.auditInserts.push(state.inserted);
        }
        resolve({ data: null, error: null });
        return;
      }
      if (state.upserted) {
        resolve({ data: null, error: null });
        return;
      }
      if (state.updated) {
        resolve({ data: null, error: null });
        return;
      }
      if (table === 'products') {
        resolve({ data: applyProductFilters(fakeDb.catalogRows), error: null });
        return;
      }
      if (table === 'product_embeddings') {
        resolve({
          data: fakeDb.embeddedIds.map((id) => ({ product_id: id })),
          error: null,
        });
        return;
      }
      if (table === 'merchants') {
        resolve({ data: [{ id: 'm-1', slug: 'amazon', name: 'Amazon' }], error: null });
        return;
      }
      if (table === 'currencies') {
        resolve({ data: [{ id: 'c-1', code: 'USD' }], error: null });
        return;
      }
      resolve({ data: [], error: null });
    };
    return chain;
  };
  return { from: (table: string) => makeBuilder(table) };
}

fakeDb.client = buildFakeService() as never;

function apiRequest(method: string, url: string, body?: unknown) {
  return new NextRequest(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

beforeEach(() => {
  auditSpy.mockClear();
  loggerSpies.error.mockClear();
  loggerSpies.warn.mockClear();
  fakeDb.auditInserts = [];
  fakeDb.auditInsertError = null;
  fakeDb.embeddedIds = ['p-9'];
  newsletterStub.result = {
    ok: true,
    sent: 2,
    failed: 0,
    total: 2,
    skippedUnsubscribed: 0,
  };
});

// Phase 5.1 (WS3): in-flight route calls, awaited in afterEach.
// Vitest does NOT cancel a timed-out test's async work — it keeps
// running. The audit spy is cleared in the next test's beforeEach,
// so a route call still running when its test ends would invoke
// the spy during the NEXT test and double-count its assertions.
// Quiescing in afterEach — which runs before the next test's
// beforeEach — guarantees no route call outlives its test's
// cleanup. (The fakes have no timers/network, so a call settles
// in milliseconds once started; the only slow step was the route
// import, now static, so this is a backstop, not the primary fix.)
const pendingRouteCalls: Array<Promise<unknown>> = [];
function track<T>(p: Promise<T>): Promise<T> {
  pendingRouteCalls.push(p);
  return p;
}

afterEach(async () => {
  // WS3: quiesce any in-flight route call before the next test's
  // beforeEach clears the audit spy / resets shared fake state.
  await Promise.allSettled(pendingRouteCalls.splice(0));
});

// ---------------------------------------------------------------------------
// Item 14 — merchants verify
// ---------------------------------------------------------------------------

describe('POST /api/v1/admin/merchants/[slug]/verify — audit wiring', () => {
  it("logs 'record' with the recorded fields", async () => {
    const res = await track(
      verifyMerchantPOST(
        apiRequest('POST', 'http://localhost/api/v1/admin/merchants/amazon/verify', {
          action: 'record',
          returnWindowDays: 30,
          warrantyMonths: 12,
        }),
        { params: { slug: 'amazon' } }
      )
    );
    expect(res.status).toBe(200);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    const call = auditSpy.mock.calls[0] as unknown[];
    expect(call[1]).toBe('admin-1');
    expect(call[2]).toBe('merchant_verify_record');
    expect(call[3]).toBe('merchant');
    expect(call[4]).toBe('m-1');
    expect(call[5]).toMatchObject({ slug: 'amazon', action: 'record' });
    expect(call[6]).toBe('1.2.3.4');
  });

  it("logs 'revoke'", async () => {
    const res = await track(
      verifyMerchantPOST(
        apiRequest('POST', 'http://localhost/api/v1/admin/merchants/amazon/verify', {
          action: 'revoke',
        }),
        { params: { slug: 'amazon' } }
      )
    );
    expect(res.status).toBe(200);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0]?.[2]).toBe('merchant_verify_revoke');
  });

  it("logs a 'verify' attempt even when the badge is not granted", async () => {
    const res = await track(
      verifyMerchantPOST(
        apiRequest('POST', 'http://localhost/api/v1/admin/merchants/amazon/verify', {
          action: 'verify',
          returnWindowDays: 30,
        }),
        { params: { slug: 'amazon' } }
      )
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect((json.data as Record<string, unknown>).verified).toBe(false);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0]?.[2]).toBe('merchant_verify_attempt');
    expect(auditSpy.mock.calls[0]?.[5]).toMatchObject({ verified: false });
  });
});

// ---------------------------------------------------------------------------
// Item 14 — community-deals moderation
// ---------------------------------------------------------------------------

describe('PATCH /api/v1/admin/community-deals/[id] — audit wiring', () => {
  it('logs approve with the applied patch', async () => {
    const res = await track(
      moderateDealPATCH(
        apiRequest('PATCH', 'http://localhost/api/v1/admin/community-deals/deal-1', {
          action: 'approve',
        }),
        { params: { id: 'deal-1' } }
      )
    );
    expect(res.status).toBe(200);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    const call = auditSpy.mock.calls[0] as unknown[];
    expect(call[1]).toBe('admin-1');
    expect(call[2]).toBe('community_deal_moderate');
    expect(call[3]).toBe('community_deal');
    expect(call[4]).toBe('deal-1');
    expect(call[5]).toMatchObject({ action: 'approve', status: 'approved' });
    expect(call[6]).toBe('1.2.3.4');
  });

  it('logs reject with the applied patch', async () => {
    const res = await track(
      moderateDealPATCH(
        apiRequest('PATCH', 'http://localhost/api/v1/admin/community-deals/deal-1', {
          action: 'reject',
        }),
        { params: { id: 'deal-1' } }
      )
    );
    expect(res.status).toBe(200);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0]?.[2]).toBe('community_deal_moderate');
    expect(auditSpy.mock.calls[0]?.[5]).toMatchObject({ action: 'reject', status: 'rejected' });
  });
});

// ---------------------------------------------------------------------------
// Item 14 — newsletter send
// ---------------------------------------------------------------------------

describe('POST /api/v1/admin/newsletter/send — audit wiring', () => {
  it('logs a successful send run with the honest counts', async () => {
    const res = await track(
      sendNewsletterPOST(
        apiRequest('POST', 'http://localhost/api/v1/admin/newsletter/send', { limit: 50 })
      )
    );
    expect(res.status).toBe(200);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    const call = auditSpy.mock.calls[0] as unknown[];
    expect(call[1]).toBe('admin-1');
    expect(call[2]).toBe('newsletter_send');
    expect(call[3]).toBe('newsletter');
    expect(call[4]).toBeNull();
    expect(call[5]).toMatchObject({ sent: 2, failed: 0, total: 2, ok: true });
  });

  it('logs a partial send (send-failed) — the run happened', async () => {
    newsletterStub.result = {
      ok: false,
      reason: 'send-failed',
      sent: 1,
      failed: 1,
      total: 2,
      skippedUnsubscribed: 0,
    };
    const res = await track(
      sendNewsletterPOST(
        apiRequest('POST', 'http://localhost/api/v1/admin/newsletter/send', {})
      )
    );
    expect(res.status).toBe(200);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0]?.[5]).toMatchObject({
      sent: 1,
      failed: 1,
      reason: 'send-failed',
    });
  });

  it('does NOT log load-failed — no send was attempted', async () => {
    newsletterStub.result = {
      ok: false,
      reason: 'load-failed',
      sent: 0,
      failed: 0,
      total: 0,
      skippedUnsubscribed: 0,
    };
    const res = await track(
      sendNewsletterPOST(
        apiRequest('POST', 'http://localhost/api/v1/admin/newsletter/send', {})
      )
    );
    expect(res.status).toBe(200);
    expect(auditSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Item 14 — visual-search backfill
// ---------------------------------------------------------------------------

describe('POST /api/v1/admin/visual-search-backfill — audit wiring', () => {
  it('logs the backfill run once, with embedded/failed counts', async () => {
    const res = await track(
      backfillPOST(
        apiRequest('POST', 'http://localhost/api/v1/admin/visual-search-backfill', {})
      )
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect((json.data as Record<string, unknown>).embedded).toBe(1);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    const call = auditSpy.mock.calls[0] as unknown[];
    expect(call[1]).toBe('admin-1');
    expect(call[2]).toBe('visual_search_backfill');
    expect(call[3]).toBe('product_embeddings');
    expect(call[4]).toBeNull();
    expect(call[5]).toMatchObject({ total: 2, alreadyEmbedded: 1, embedded: 1, failed: 0 });
  });

  it('holds BOTH products when two rows share a GTIN under different slugs (M1)', async () => {
    // Phase 4 (security, M1): the route used to call the identity
    // guard with name/slug/brand only, so the GTIN leg could
    // never fire and both twins were embedded. The guard is
    // symmetric — each twin matches the other — so BOTH land in
    // held[] and neither is embedded until a human resolves
    // which row is canonical.
    const originalRows = fakeDb.catalogRows;
    fakeDb.catalogRows = [
      {
        id: 'p-1',
        slug: 'acme-widget',
        name: 'Acme Widget',
        brand: 'Acme',
        description: 'A widget',
        gtin: '719192194052',
        model_number: null,
      },
      {
        id: 'p-2',
        slug: 'acme-widget-copy',
        name: 'Acme Widget Copy',
        brand: 'Acme',
        description: 'A widget copy',
        gtin: '719192194052',
        model_number: null,
      },
    ];
    fakeDb.embeddedIds = [];
    try {
      const res = await track(
        backfillPOST(
          apiRequest('POST', 'http://localhost/api/v1/admin/visual-search-backfill', {})
        )
      );
      expect(res.status).toBe(200);
      const json = (await res.json()) as Record<string, unknown>;
      const data = json.data as Record<string, unknown>;
      expect(data.embedded).toBe(0);
      expect(
        (data.held as Array<{ slug: string; reason: string }>).map((h) => h.slug)
      ).toEqual(['acme-widget', 'acme-widget-copy']);
    } finally {
      fakeDb.catalogRows = originalRows;
      fakeDb.embeddedIds = ['p-9'];
    }
  });
});

// ---------------------------------------------------------------------------
// Item 14 + Section 20, §12 #98 — intake approve audits via
// recordAdminAction (uniform schema + IP capture), not the old
// direct insert. The helper never throws, so an audit failure can
// never fail the batch that was already approved.
// ---------------------------------------------------------------------------

describe('POST /api/v1/admin/intake approve — audit via recordAdminAction (§12 #98)', () => {
  it('audits the approve through recordAdminAction and returns 200 with the insert', async () => {
    const res = await track(
      intakePOST(
        apiRequest('POST', 'http://localhost/api/v1/admin/intake', {
          action: 'approve',
          rows: [
            {
              rowNumber: 2,
              name: 'MacBook Air 13',
              slug: 'macbook-air-13',
              brand: 'Apple',
              category: 'Laptops',
              price: '999',
              currency: 'USD',
              merchant: 'amazon',
            },
          ],
          includeRowNumbers: [],
        })
      )
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect((json.data as Record<string, unknown>).inserted).toEqual(['macbook-air-13']);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    const call = auditSpy.mock.calls[0] as unknown[];
    expect(call[1]).toBe('admin-1');
    expect(call[2]).toBe('catalog_intake_approve');
    expect(call[3]).toBe('products');
    expect(call[4]).toBeNull();
    expect(call[5]).toMatchObject({
      source: 'manual-intake',
      inserted: ['macbook-air-13'],
    });
    expect(call[6]).toBe('1.2.3.4');
  });

  it('an audit-insert failure does not break the approve — 200 + insert still returned', async () => {
    // The old direct-insert path logged 'catalog intake: audit log
    // insert failed' here. That path is gone: the approve now goes
    // through recordAdminAction, which swallows an insert failure
    // itself (see the `recordAdminAction` block below) — so even
    // with the underlying insert errored, the batch succeeds and
    // the audit call is still made.
    fakeDb.auditInsertError = { message: 'audit insert boom' };
    const res = await track(
      intakePOST(
        apiRequest('POST', 'http://localhost/api/v1/admin/intake', {
          action: 'approve',
          rows: [
            {
              rowNumber: 2,
              name: 'MacBook Air 13',
              slug: 'macbook-air-13',
              brand: 'Apple',
              category: 'Laptops',
              price: '999',
              currency: 'USD',
              merchant: 'amazon',
            },
          ],
          includeRowNumbers: [],
        })
      )
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect((json.data as Record<string, unknown>).inserted).toEqual(['macbook-air-13']);
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0]?.[2]).toBe('catalog_intake_approve');
    expect(loggerSpies.error).not.toHaveBeenCalledWith(
      'catalog intake: audit log insert failed',
      expect.anything()
    );
  });
});

// ---------------------------------------------------------------------------
// Item 14 — the helper itself never throws (real implementation).
// ---------------------------------------------------------------------------

describe('recordAdminAction — never breaks the caller', () => {
  // Task 12 (F6/H-6): recordAdminAction now re-verifies the admin
  // before writing, so these fake clients must answer the
  // `profiles` role read with an admin row (the insert behaviour
  // each test pins is unchanged).
  const adminProfileChain = {
    select: () => adminProfileChain,
    eq: () => adminProfileChain,
    single: async () => ({
      data: { role_id: 'role-admin', roles: { name: 'admin', permissions: ['*'] } },
      error: null,
    }),
  };
  it('resolves (never throws) when the insert throws, and logs it', async () => {
    const throwingClient = {
      from: (table: string) =>
        table === 'profiles'
          ? adminProfileChain
          : {
              insert: () => {
                throw new Error('db down');
              },
            },
    };
    // Phase 5.1: the real module import was hoisted to module
    // scope (adminActualPromise) — same module, same mock bypass.
    const actual = await adminActualPromise;
    // Phase 4 (security, M6): the helper now REPORTS the loss
    // instead of only logging it — {ok:false}, never a throw.
    await expect(
      actual.recordAdminAction(
        throwingClient as never,
        'admin-1',
        'test_action',
        'merchant',
        'm-1',
        null,
        '1.2.3.4'
      )
    ).resolves.toEqual({ ok: false });
    expect(loggerSpies.error).toHaveBeenCalledWith(
      'recordAdminAction: unexpected error',
      expect.objectContaining({ error: expect.stringContaining('db down') })
    );
  });

  it('returns {ok:true} when the insert succeeds and {ok:false} on an insert error (M6)', async () => {
    const okClient = {
      from: (table: string) =>
        table === 'profiles'
          ? adminProfileChain
          : { insert: async () => ({ error: null }) },
    };
    // Phase 5.1: see the hoisted adminActualPromise note above.
    const actual = await adminActualPromise;
    await expect(
      actual.recordAdminAction(
        okClient as never,
        'admin-1',
        'test_action',
        'merchant',
        'm-1',
        null,
        '1.2.3.4'
      )
    ).resolves.toEqual({ ok: true });
    const failingClient = {
      from: (table: string) =>
        table === 'profiles'
          ? adminProfileChain
          : {
              insert: async () => ({ error: { message: 'insert boom' } }),
            },
    };
    await expect(
      actual.recordAdminAction(
        failingClient as never,
        'admin-1',
        'test_action',
        'merchant',
        'm-1',
        null,
        '1.2.3.4'
      )
    ).resolves.toEqual({ ok: false });
  });
});

// ---------------------------------------------------------------------------
// Item 15 — migration 017: admin_audit_logs is append-only.
// ---------------------------------------------------------------------------

describe('migration 017 — audit log append-only (SQL text)', () => {
  const sql = readFileSync(
    join(process.cwd(), 'supabase/migrations/20261105190000_017_admin_only_catalog_writes.sql'),
    'utf8'
  );

  it('grants only INSERT on admin_audit_logs', () => {
    expect(sql).toContain('CREATE POLICY insert_admin_audit_logs');
  });

  it('has NO UPDATE or DELETE policy on admin_audit_logs', () => {
    expect(sql).not.toContain('CREATE POLICY update_admin_audit_logs');
    expect(sql).not.toContain('CREATE POLICY delete_admin_audit_logs');
  });

  it('still drops any pre-existing UPDATE/DELETE policies on re-apply', () => {
    expect(sql).toContain('DROP POLICY IF EXISTS update_admin_audit_logs ON admin_audit_logs');
    expect(sql).toContain('DROP POLICY IF EXISTS delete_admin_audit_logs ON admin_audit_logs');
  });

  it('documents the append-only intent in the file', () => {
    expect(sql).toMatch(/APPEND-ONLY/i);
  });
});
