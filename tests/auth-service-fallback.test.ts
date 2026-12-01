/**
 * Repair Agent B (B1, B5, B9, B10, B14) — runtime fail-loud tests.
 *
 * - B1: ingestion + worker processors FAIL LOUD (throw) when
 *   SUPABASE_SERVICE_ROLE_KEY is not configured — the anon key is
 *   never substituted. With the key set, the mocked client is
 *   built with the SERVICE key.
 * - B5: GET /api/v1/pools/[id] and GET /api/v1/pools return
 *   counts only — no creatorId / creator_id, no per-member userId.
 * - B9: guest push DELETE takes the token from the JSON body;
 *   a token sent in the query string is IGNORED (the request
 *   falls through to auth and is rejected).
 * - B10: the durable-quota in-memory fallback logs LOUD
 *   (logger.error) in production, while still failing open.
 * - B14: tryStartRefreshRun fails CLOSED when the
 *   price_refresh_runs table is missing (migration 040).
 *
 * All Supabase access is faked (no DB, no network). The service
 * key is stubbed per-test via process.env — the two B1 clients
 * read it at call time (env snapshot first, then process.env),
 * so no global setup change is needed and the tests that pin the
 * key as unset (tests/compare-prices.test.ts) are unaffected.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

// ---------------------------------------------------------------------------
// Shared fakes
// ---------------------------------------------------------------------------

const sbState = vi.hoisted(() => ({
  createClientCalls: [] as Array<{ url: string; key: string }>,
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: (url: string, key: string) => {
    sbState.createClientCalls.push({ url, key });
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.eq = () => chain;
    chain.is = () => chain;
    chain.lt = () => chain;
    chain.limit = () => chain;
    chain.order = () => chain;
    chain.in = () => chain;
    chain.insert = () => chain;
    chain.update = () => chain;
    chain.upsert = () => chain;
    chain.maybeSingle = async () => ({ data: null, error: null });
    chain.single = async () => ({ data: { id: 'row-1' }, error: null });
    chain.then = (
      onFulfilled: (v: { data: unknown; error: unknown }) => unknown,
      onRejected?: (e: unknown) => unknown
    ) =>
      Promise.resolve({ data: [], error: null }).then(
        onFulfilled as never,
        onRejected as never
      );
    return { from: (_table: string) => chain };
  },
}));

const poolState = vi.hoisted(() => ({
  deleteEqs: [] as Array<{ column: string; value: unknown }>,
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: null } }) },
    from: (table: string) => new (class {
      select() {
        return this;
      }
      eq() {
        return this;
      }
      order() {
        return this;
      }
      limit() {
        return this;
      }
      in() {
        return this;
      }
      async maybeSingle() {
        if (table === 'pools') {
          return {
            data: {
              id: 'pool-1',
              product_id: 'prod-1',
              product_name: 'Widget',
              region_code: 'US',
              city: null,
              shipping_estimate_usd: 10,
              target_quantity: 5,
              bulk_note: null,
              threshold: 3,
              creator_id: 'creator-uuid-1',
              status: 'open',
              created_at: '2026-11-01T00:00:00.000Z',
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }
      then(
        onFulfilled: (v: { data: unknown; error: unknown }) => unknown,
        onRejected?: (e: unknown) => unknown
      ) {
        let data: unknown = [];
        if (table === 'pool_members') {
          data = [
            { user_id: 'member-uuid-1', pool_id: 'pool-1' },
            { user_id: 'member-uuid-2', pool_id: 'pool-1' },
          ];
        } else if (table === 'pool_member_quantities') {
          data = [{ user_id: 'member-uuid-1', pool_id: 'pool-1', quantity: 2 }];
        } else if (table === 'pools') {
          data = [
            {
              id: 'pool-1',
              product_id: 'prod-1',
              product_name: 'Widget',
              region_code: 'US',
              city: null,
              shipping_estimate_usd: 10,
              target_quantity: 5,
              bulk_note: null,
              threshold: 3,
              creator_id: 'creator-uuid-1',
              status: 'open',
              created_at: '2026-11-01T00:00:00.000Z',
            },
          ];
        }
        return Promise.resolve({ data, error: null }).then(
          onFulfilled as never,
          onRejected as never
        );
      }
    })(),
  }),
}));

vi.mock('@/lib/supabase/service', () => ({
  createSupabaseServiceClient: () => ({
    from: (_table: string) => {
      const chain: Record<string, unknown> = {};
      chain.delete = () => chain;
      chain.eq = (column: string, value: unknown) => {
        poolState.deleteEqs.push({ column, value });
        return chain;
      };
      chain.then = (
        onFulfilled: (v: { data: unknown; error: unknown }) => unknown,
        onRejected?: (e: unknown) => unknown
      ) =>
        Promise.resolve({ data: null, error: null }).then(
          onFulfilled as never,
          onRejected as never
        );
      return chain;
    },
  }),
}));

import { ingestProduct } from '@/services/pipeline/ingestion';
import { processors } from '@/lib/workers/processors';
import { GET as getPoolDetail } from '@/app/api/v1/pools/[id]/route';
import { GET as getPools } from '@/app/api/v1/pools/route';
import { DELETE as deletePush } from '@/app/api/v1/push/subscribe/route';
import { tryStartRefreshRun } from '@/services/refresh-run';
import { createDurableQuotaStore } from '@/lib/api-quota';

const VALID_RAW = {
  externalId: 'ext-sony-1',
  retailerSlug: 'amazon',
  name: 'Sony WH-1000XM5',
  description: 'Noise cancelling headphones',
  brand: 'Sony',
  category: 'Electronics > Headphones',
  gtin: '027242920910',
  images: ['https://images.unsplash.com/photo-1505740420928-5e560c06d30e'],
  price: 299,
  currency: 'USD',
  availability: 'in_stock' as const,
  url: 'https://www.amazon.com/dp/B09XS7JWHH',
};

beforeEach(() => {
  sbState.createClientCalls = [];
  poolState.deleteEqs = [];
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

afterEach(() => {
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// B1 — fail loud without a service key
// ---------------------------------------------------------------------------

describe('service-role clients fail loud without a key (B1)', () => {
  it('ingestion.ts has no anon-key fallback left', async () => {
    const { readFileSync } = await import('node:fs');
    const ingestion = readFileSync(`${process.cwd()}/services/pipeline/ingestion.ts`, 'utf8');
    expect(ingestion).not.toContain('supabaseServiceRoleKey ?? env.supabaseAnonKey');
    expect(ingestion).toContain('SUPABASE_SERVICE_ROLE_KEY is not configured');
    const processorsSrc = readFileSync(`${process.cwd()}/lib/workers/processors.ts`, 'utf8');
    expect(processorsSrc).not.toContain('supabaseServiceRoleKey ?? env.supabaseAnonKey');
    expect(processorsSrc).toContain('SUPABASE_SERVICE_ROLE_KEY is not configured');
  });

  it('ingestProduct throws (never builds an anon client) when the key is missing', async () => {
    await expect(ingestProduct(VALID_RAW as never, 'test-provider')).rejects.toThrow(
      'SUPABASE_SERVICE_ROLE_KEY is not configured'
    );
    expect(sbState.createClientCalls).toHaveLength(0);
  });

  it('ingestProduct builds the client with the SERVICE key when it is set', async () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
    const result = await ingestProduct(VALID_RAW as never, 'test-provider');
    // The fake client has no retailer row, so ingestion rejects
    // there — but only AFTER building the service client.
    expect(result.success).toBe(false);
    expect(result.errors?.[0]).toContain('Unknown retailer: amazon');
    expect(sbState.createClientCalls).toHaveLength(1);
    expect(sbState.createClientCalls[0].key).toBe('test-service-role-key');
    expect(sbState.createClientCalls[0].key).not.toBe('placeholder-anon-key');
  });

  it('product.validate processor throws when the key is missing', async () => {
    await expect(
      processors['product.validate']({ id: 'job-1', type: 'product.validate', data: {} } as never)
    ).rejects.toThrow('SUPABASE_SERVICE_ROLE_KEY is not configured');
    expect(sbState.createClientCalls).toHaveLength(0);
  });

  it('product.validate processor runs with the SERVICE key when it is set', async () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
    const result = await processors['product.validate']({
      id: 'job-1',
      type: 'product.validate',
      data: {},
    } as never);
    expect(result.success).toBe(true);
    expect(result.processed).toBe(0);
    expect(sbState.createClientCalls[0].key).toBe('test-service-role-key');
  });
});

// ---------------------------------------------------------------------------
// B5 — pools detail/list leak no member UUIDs
// ---------------------------------------------------------------------------

describe('pools endpoints return counts only, no member UUIDs (B5)', () => {
  it('GET /api/v1/pools/[id] omits creatorId and per-member userIds', async () => {
    const req = new NextRequest('http://localhost/api/v1/pools/pool-1', {
      headers: { 'x-real-ip': '203.0.113.51' },
    });
    const res = await getPoolDetail(req, { params: { id: 'pool-1' } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data.creatorId).toBeUndefined();
    expect(body.data.memberCount).toBe(2);
    expect(body.data.quantities).toEqual([2, 1]);
    expect(JSON.stringify(body)).not.toContain('member-uuid-1');
    expect(JSON.stringify(body)).not.toContain('member-uuid-2');
    expect(JSON.stringify(body)).not.toContain('creator-uuid-1');
  });

  it('GET /api/v1/pools omits creator_id from list rows', async () => {
    const req = new NextRequest('http://localhost/api/v1/pools?productId=prod-1', {
      headers: { 'x-real-ip': '203.0.113.52' },
    });
    const res = await getPools(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<Record<string, unknown>> };
    expect(body.data).toHaveLength(1);
    expect(body.data[0].creator_id).toBeUndefined();
    expect(body.data[0].creatorId).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('creator-uuid-1');
  });
});

// ---------------------------------------------------------------------------
// B9 — guest push token in the body, never the URL
// ---------------------------------------------------------------------------

describe('guest push unsubscribe takes the token from the body (B9)', () => {
  it('client sends the token in a JSON body, not a query string', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(`${process.cwd()}/lib/push-client.ts`, 'utf8');
    expect(src).toContain("body: JSON.stringify({");
    expect(src).toContain('guestToken');
    // The guest DELETE fetch no longer builds a query string at all.
    expect(src).not.toMatch(/push\/subscribe\?\$\{params/);
    expect(src).not.toContain("params.set('guestToken'");
  });

  it('DELETE with a JSON body unsubscribes the guest', async () => {
    const req = new NextRequest('http://localhost/api/v1/push/subscribe', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'x-real-ip': '203.0.113.53' },
      body: JSON.stringify({ endpoint: 'https://push.example/abc', guestToken: 'guest-token-1' }),
    });
    const res = await deletePush(req);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { unsubscribed: boolean; guest: boolean } };
    expect(body.data).toEqual({ unsubscribed: true, guest: true });
    expect(poolState.deleteEqs).toContainEqual({ column: 'guest_token', value: 'guest-token-1' });
    expect(poolState.deleteEqs).toContainEqual({ column: 'endpoint', value: 'https://push.example/abc' });
  });

  it('DELETE with the token in the query string does NOT unsubscribe the guest', async () => {
    const req = new NextRequest(
      'http://localhost/api/v1/push/subscribe?endpoint=https%3A%2F%2Fpush.example%2Fabc&guestToken=guest-token-1',
      { method: 'DELETE', headers: { 'x-real-ip': '203.0.113.54' } }
    );
    const res = await deletePush(req);
    // No guest token is read from the query, so the request falls
    // through to auth — and there is no session here.
    expect(res.status).toBe(401);
    expect(poolState.deleteEqs).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// B10 — quota fallback logs LOUD in production
// ---------------------------------------------------------------------------

describe('durable quota fallback logs loud in production (B10)', () => {
  it('logs an error (and still fails open) when the durable store is unavailable in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = createDurableQuotaStore({ serviceClient: null });
      const decision = await store.checkAndIncrement('key:aaaa', 1, 'free', new Date('2026-11-10T10:00:00.000Z'));
      expect(decision.allowed).toBe(true);
      expect(decision.used).toBe(1);
      expect(errorSpy).toHaveBeenCalled();
      expect(
        errorSpy.mock.calls.some((args) => String(args[0]).includes('in-memory quota'))
      ).toBe(true);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('does NOT log an error outside production', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const store = createDurableQuotaStore({ serviceClient: null });
      await store.checkAndIncrement('key:aaaa', 1, 'free', new Date('2026-11-10T10:00:00.000Z'));
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// B14 — refresh guard fails closed on a missing table
// ---------------------------------------------------------------------------

describe('refresh guard fails closed when the runs table is missing (B14)', () => {
  it('tryStartRefreshRun skips with guard-error, never starts unguarded', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fakeClient = {
        from: () => ({
          select: () => ({
            eq: () => ({
              order: () => ({
                limit: async () => ({
                  data: null,
                  error: { code: 'PGRST205', message: "Could not find the table 'price_refresh_runs'" },
                }),
              }),
            }),
          }),
        }),
      } as never;
      const res = await tryStartRefreshRun(fakeClient, 'prices-refresh');
      expect(res.started).toBe(false);
      expect(res.reason).toBe('guard-error');
      expect(res.error).toContain('migration 040');
    } finally {
      errorSpy.mockRestore();
    }
  });
});
