/**
 * Task 12 (F6/H-6) — service-layer admin authorization boundary.
 *
 * The F6 gap: the service-layer admin re-check was OPTIONAL
 * (`assertAdminServiceAccess` only when `adminUserId !== undefined`,
 * and `services/admin-products.ts` had zero occurrences), so a
 * route/page guard regression — or a future unguarded caller —
 * could reach admin data and mutations through the service-role
 * client (which bypasses RLS). The fix makes `adminUserId`
 * REQUIRED on every admin service operation and re-verifies it
 * against the live role on every call, before any table is
 * touched.
 *
 * These tests drive the REAL service functions (not source
 * strings) against a fake Supabase client whose `profiles` table
 * is configurable per test, and prove the boundary:
 *
 * - An authorized admin succeeds (reads return data, writes mutate).
 * - An ordinary user, a missing profile, a revoked admin, and a
 *   role without the admin permission are all DENIED (throw).
 * - A spoofed admin claim (an id whose DB row is not an admin) is
 *   DENIED — the service re-reads the role, it never trusts the
 *   caller's claim.
 * - A verification error (DB error) and an unexpected exception
 *   both fail CLOSED (throw, no data, no mutation).
 * - A denied write performs NO mutation and NO partial mutation
 *   (the update / the soft-delete cascade are never invoked).
 * - Revocation takes effect immediately: the same id succeeds
 *   while it is an admin and is denied as soon as the DB row
 *   changes to a non-admin (the role is re-read per call, never
 *   cached in the session/JWT).
 * - The deliberately-ungated paths still work: the public-shared
 *   `getProductQualityContexts` (no admin id needed) and the
 *   system writer `insertErrorLogRow` (called from non-admin
 *   paths). `recordAdminAction` with a non-admin id returns
 *   `{ ok: false }` and writes no row (it never throws by design).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { AnySupabaseClient } from '@/lib/supabase/types';
import {
  updateAdminProduct,
  deleteAdminProduct,
  listAdminProducts,
  getProductQualityContexts,
} from '@/services/admin-products';
import { getAdminDataQualitySummary } from '@/services/admin-data-quality';
import { listDeadLetterFailures, insertErrorLogRow } from '@/services/error-log-admin';
import { recordAdminAction } from '@/services/admin';

// ---------------------------------------------------------------------------
// Fake Supabase client: every builder method returns the same
// thenable chain, which resolves to the result configured for the
// table being queried. Mutation calls (update/insert/delete) are
// recorded so a test can prove a denied operation performed NO
// mutation at all.
// ---------------------------------------------------------------------------

type FakeResult = {
  data: unknown;
  error: { code?: string; message: string } | null;
  count?: number | null;
};

const CHAIN_METHODS = [
  'select', 'eq', 'neq', 'is', 'or', 'order', 'range', 'limit',
  'in', 'lt', 'lte', 'gte', 'maybeSingle', 'single',
  'update', 'insert', 'delete',
] as const;

const ADMIN_PROFILE_ROW = {
  role_id: 'role-admin',
  roles: { name: 'admin', permissions: ['*'] },
};
const USER_PROFILE_ROW = {
  role_id: 'role-user',
  roles: { name: 'user', permissions: [] },
};
const ADMIN_NO_PERMISSION_ROW = {
  role_id: 'role-admin',
  roles: { name: 'admin', permissions: ['manage:products'] },
};

function makeFakeClient(overrides: {
  profiles?: FakeResult;
  products?: FakeResult;
  merchant_products?: FakeResult;
  error_log?: FakeResult;
  admin_audit_logs?: FakeResult;
  throwOnProfiles?: unknown;
}) {
  const calls: Array<{ table: string; method: string }> = [];
  const handler = (table: string): FakeResult => {
    if (table === 'profiles' && overrides.profiles) return overrides.profiles;
    if (table === 'products' && overrides.products) return overrides.products;
    if (table === 'merchant_products' && overrides.merchant_products)
      return overrides.merchant_products;
    if (table === 'error_log' && overrides.error_log) return overrides.error_log;
    if (table === 'admin_audit_logs' && overrides.admin_audit_logs)
      return overrides.admin_audit_logs;
    return { data: [], error: null };
  };
  const client = {
    calls,
    from: (table: string) => {
      if (table === 'profiles' && overrides.throwOnProfiles !== undefined) {
        // The profiles read itself throws (unexpected exception).
        throw overrides.throwOnProfiles;
      }
      const result = handler(table);
      const chain: Record<string, unknown> = {
        then: (resolve: (value: FakeResult) => void) => resolve(result),
      };
      for (const method of CHAIN_METHODS) {
        chain[method] = (..._args: unknown[]) => {
          if (method === 'update' || method === 'insert' || method === 'delete') {
            calls.push({ table, method });
          }
          return chain;
        };
      }
      return chain;
    },
  };
  return client as unknown as AnySupabaseClient & {
    calls: Array<{ table: string; method: string }>;
  };
}

const ok = (data: unknown): FakeResult => ({ data, error: null });
const err = (message: string, code?: string): FakeResult => ({
  data: null,
  error: { code, message },
});
const adminProfiles = (): FakeResult => ok(ADMIN_PROFILE_ROW);
const userProfiles = (): FakeResult => ok(USER_PROFILE_ROW);
const adminNoPermissionProfiles = (): FakeResult => ok(ADMIN_NO_PERMISSION_ROW);

const PRODUCT_ROW = {
  id: 'prod-1',
  name: 'MacBook Air 13',
  slug: 'macbook-air-13',
  brand: 'Apple',
  category: 'Laptops',
  description: 'Thin and light laptop.',
  image_url: 'https://example.com/macbook.jpg',
  gtin: '4006381333931',
  status: 'published',
  price_verification_status: 'verified',
  price_verified_at: '2026-11-12T08:00:00.000Z',
  created_at: '2026-11-01T00:00:00.000Z',
  updated_at: '2026-11-01T00:00:00.000Z',
  deleted_at: null,
};

describe('F6 — authorized administrator succeeds', () => {
  it('updateAdminProduct mutates the product for an admin', async () => {
    const client = makeFakeClient({
      profiles: adminProfiles(),
      products: ok(PRODUCT_ROW),
    });
    const result = await updateAdminProduct(
      client,
      'prod-1',
      { name: 'Renamed' },
      { adminUserId: 'admin-1' }
    );
    expect(result.error).toBeUndefined();
    expect(result.product?.name).toBe('MacBook Air 13');
    expect(client.calls.some((c) => c.table === 'products' && c.method === 'update')).toBe(true);
  });

  it('listAdminProducts returns admin-only rows for an admin', async () => {
    const client = makeFakeClient({
      profiles: adminProfiles(),
      products: ok([PRODUCT_ROW]),
    });
    const result = await listAdminProducts(client, {}, { adminUserId: 'admin-1' });
    expect(result.products.length).toBe(1);
    expect(result.products[0].id).toBe('prod-1');
  });

  it('getAdminDataQualitySummary reads for an admin', async () => {
    const client = makeFakeClient({ profiles: adminProfiles() });
    const summary = await getAdminDataQualitySummary(client, { adminUserId: 'admin-1' });
    expect(summary).toBeDefined();
    expect(summary.verification).toBeDefined();
  });

  it('listDeadLetterFailures reads for an admin', async () => {
    const client = makeFakeClient({
      profiles: adminProfiles(),
      error_log: ok([]),
    });
    const result = await listDeadLetterFailures(client, 10, { adminUserId: 'admin-1' });
    expect(result.failures).toEqual([]);
  });
});

describe('F6 — ordinary user, missing profile, and spoofed claims are denied', () => {
  it('an ordinary authenticated user (role user) is denied on a write', async () => {
    const client = makeFakeClient({
      profiles: userProfiles(),
      products: ok(PRODUCT_ROW),
    });
    await expect(
      updateAdminProduct(client, 'prod-1', { name: 'Renamed' }, { adminUserId: 'user-1' })
    ).rejects.toThrow('Admin access required');
    // The mutation was never attempted.
    expect(client.calls.some((c) => c.table === 'products' && c.method === 'update')).toBe(false);
  });

  it('an ordinary authenticated user is denied on a read', async () => {
    const client = makeFakeClient({
      profiles: userProfiles(),
      products: ok([PRODUCT_ROW]),
    });
    await expect(
      listAdminProducts(client, {}, { adminUserId: 'user-1' })
    ).rejects.toThrow('Admin access required');
  });

  it('an unauthenticated caller (no profile row) is denied', async () => {
    const client = makeFakeClient({
      profiles: ok(null),
      products: ok([PRODUCT_ROW]),
    });
    await expect(
      listAdminProducts(client, {}, { adminUserId: 'ghost-1' })
    ).rejects.toThrow('Admin access required');
  });

  it('a spoofed admin claim is denied — the service re-reads the role, it never trusts the id', async () => {
    // The caller passes an id and claims admin access, but the
    // database row for that id is an ordinary user. The service
    // re-reads the row and denies.
    const client = makeFakeClient({
      profiles: userProfiles(),
      products: ok(PRODUCT_ROW),
    });
    await expect(
      deleteAdminProduct(client, 'prod-1', { adminUserId: 'user-1' })
    ).rejects.toThrow('Admin access required');
    expect(client.calls.some((c) => c.table === 'products' && c.method === 'update')).toBe(false);
    expect(client.calls.some((c) => c.table === 'merchant_products' && c.method === 'update')).toBe(false);
  });

  it('an admin-named role WITHOUT the admin permission is denied (permissions JSONB enforced)', async () => {
    const client = makeFakeClient({
      profiles: adminNoPermissionProfiles(),
      products: ok([PRODUCT_ROW]),
    });
    await expect(
      listAdminProducts(client, {}, { adminUserId: 'admin-1' })
    ).rejects.toThrow('Admin access required');
  });
});

describe('F6 — revocation takes effect immediately (no stale privilege)', () => {
  it('the same id succeeds while it is an admin and is denied as soon as the DB row changes', async () => {
    // First call: the id is an admin — succeeds.
    const adminClient = makeFakeClient({
      profiles: adminProfiles(),
      products: ok([PRODUCT_ROW]),
    });
    const okResult = await listAdminProducts(adminClient, {}, { adminUserId: 'admin-1' });
    expect(okResult.products.length).toBe(1);
    // The admin is revoked (role changed to user in the DB).
    // The next call re-reads the row — there is no cached claim
    // to fall back on — so it is denied.
    const revokedClient = makeFakeClient({
      profiles: userProfiles(),
      products: ok([PRODUCT_ROW]),
    });
    await expect(
      listAdminProducts(revokedClient, {}, { adminUserId: 'admin-1' })
    ).rejects.toThrow('Admin access required');
  });
});

describe('F6 — verification errors fail closed', () => {
  it('a database error while verifying the role denies the operation (no data, no mutation)', async () => {
    const client = makeFakeClient({
      profiles: err('connection refused'),
      products: ok([PRODUCT_ROW]),
    });
    await expect(
      listAdminProducts(client, {}, { adminUserId: 'admin-1' })
    ).rejects.toThrow('Admin access required');
  });

  it('an unexpected exception while verifying the role denies the operation', async () => {
    const client = makeFakeClient({
      throwOnProfiles: new TypeError('cannot read properties of null'),
      products: ok(PRODUCT_ROW),
    });
    await expect(
      updateAdminProduct(client, 'prod-1', { name: 'Renamed' }, { adminUserId: 'admin-1' })
    ).rejects.toThrow('Admin access required');
    expect(client.calls.some((c) => c.table === 'products' && c.method === 'update')).toBe(false);
  });
});

describe('F6 — no partial mutation on authorization failure', () => {
  it('deleteAdminProduct performs NEITHER the product soft-delete NOR the listing cascade when denied', async () => {
    const client = makeFakeClient({
      profiles: userProfiles(),
      products: ok({ id: 'prod-1', deleted_at: null }),
      merchant_products: ok([]),
    });
    await expect(
      deleteAdminProduct(client, 'prod-1', { adminUserId: 'user-1' })
    ).rejects.toThrow('Admin access required');
    // Neither the product row nor any merchant listing was touched.
    expect(client.calls.filter((c) => c.method === 'update')).toEqual([]);
  });

  it('a denied admin read returns no rows at all (not an empty result that hides the denial)', async () => {
    const client = makeFakeClient({
      profiles: userProfiles(),
      error_log: ok([{ id: 'e1', message: 'boom' }]),
    });
    // listDeadLetterFailures throws on a failed check — it does
    // NOT return `{ failures: [] }`, which would hide the denial.
    await expect(
      listDeadLetterFailures(client, 10, { adminUserId: 'user-1' })
    ).rejects.toThrow('Admin access required');
  });
});

describe('F6 — deliberately ungated paths still work', () => {
  it('getProductQualityContexts works WITHOUT an admin id (public-shared read)', async () => {
    const client = makeFakeClient({
      products: ok([]),
    });
    // No adminUserId argument at all — the public product page
    // calls this with its session client (RLS-filtered).
    const result = await getProductQualityContexts(client, ['prod-1']);
    expect(result.contexts.has('prod-1')).toBe(true);
    expect(result.merchantSourceMissing).toBe(false);
  });

  it('insertErrorLogRow works WITHOUT an admin id (system writer, called from non-admin paths)', async () => {
    const client = makeFakeClient({
      error_log: ok([{ id: 'e1' }]),
    });
    const outcome = await insertErrorLogRow(client, {
      level: 'error',
      route: 'test.route',
      message: 'test error',
      meta: undefined,
    });
    expect(outcome).toBeDefined();
    expect(client.calls.some((c) => c.table === 'error_log' && c.method === 'insert')).toBe(true);
  });

  it('recordAdminAction with a non-admin id writes NO audit row and returns ok:false (never throws)', async () => {
    const client = makeFakeClient({
      profiles: userProfiles(),
      admin_audit_logs: ok(null),
    });
    const result = await recordAdminAction(
      client,
      'user-1',
      'product_update',
      'product',
      'prod-1',
      null,
      null
    );
    expect(result).toEqual({ ok: false });
    expect(client.calls.some((c) => c.table === 'admin_audit_logs' && c.method === 'insert')).toBe(false);
  });

  it('recordAdminAction with an admin id writes the audit row', async () => {
    const client = makeFakeClient({
      profiles: adminProfiles(),
      admin_audit_logs: ok(null),
    });
    const result = await recordAdminAction(
      client,
      'admin-1',
      'product_update',
      'product',
      'prod-1',
      null,
      null
    );
    expect(result).toEqual({ ok: true });
    expect(client.calls.some((c) => c.table === 'admin_audit_logs' && c.method === 'insert')).toBe(true);
  });
});
