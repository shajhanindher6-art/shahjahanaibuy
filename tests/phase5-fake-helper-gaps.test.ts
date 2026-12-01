/**
 * Phase 5 WS3 — regression tests for the five fake-helper gaps
 * fixed in tests/helpers/fake-supabase.ts (audit §A6 / §F3).
 *
 * Each test pins the PostgREST behaviour the old fake got wrong:
 *  (1) select() ignored the column list (returned full rows);
 *  (2) is('col', null) used strict equality, so a seeded row
 *      missing the key failed while the real column is NULL;
 *  (3) or() split conditions on ',' — a value containing a comma
 *      silently dropped the condition;
 *  (4) likeMatch _/% did not match newlines (SQL LIKE does);
 *  (5) count 'planned'/'estimated' returned null.
 *
 * No DB, no network: the shared fake only.
 */
import { describe, it, expect } from 'vitest';
import { createFakeSupabaseClient } from '@/tests/helpers/fake-supabase';

const ROWS = [
  { id: 'a', name: 'Acme, Inc.', brand: 'Acme', price: 10, deleted_at: null, notes: 'line1\nline2' },
  { id: 'b', name: 'Beta', brand: 'Beta', price: 20, deleted_at: '2026-01-01T00:00:00.000Z', notes: 'plain' },
  // No deleted_at key at all — the real column is always present
  // (NULL by default), so this row counts as not-deleted.
  { id: 'c', name: 'Gamma', brand: 'Acme', price: 30, notes: 'a\nb' },
];

describe('fake helper gap (1) — select() projects only the requested columns', () => {
  it("select('id, name') returns only those keys", async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const { data, error } = await client.from('products').select('id, name');
    expect(error).toBeNull();
    expect(data).toEqual([
      { id: 'a', name: 'Acme, Inc.' },
      { id: 'b', name: 'Beta' },
      { id: 'c', name: 'Gamma' },
    ]);
  });

  it("select('*') still returns the full row", async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const { data } = await client.from('products').select('*').eq('id', 'a');
    expect(data).toEqual([ROWS[0]]);
  });

  it("an 'alias:col' segment renames the key", async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const { data } = await client.from('products').select('label:name, price').eq('id', 'b');
    expect(data).toEqual([{ label: 'Beta', price: 20 }]);
  });

  it('a requested column absent from the stored row stays absent (never synthesised)', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const { data } = await client.from('products').select('id, missing_col').eq('id', 'a');
    expect(data).toEqual([{ id: 'a' }]);
  });

  it("an embedded select ('*, merchants(*)') falls back to the full row (documented, not modelled)", async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const { data } = await client.from('products').select('*, merchants(*)').eq('id', 'a');
    expect(data).toEqual([ROWS[0]]);
  });

  it('projection applies to maybeSingle results too', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const { data } = await client.from('products').select('id').eq('id', 'b').maybeSingle();
    expect(data).toEqual({ id: 'b' });
  });
});

describe("fake helper gap (2) — is('col', null) matches a missing key", () => {
  it('matches both explicit null and a missing key, but not a set value', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const alive = await client.from('products').select('id').is('deleted_at', null);
    expect((alive.data as Array<{ id: string }>).map((r) => r.id)).toEqual(['a', 'c']);
    const deleted = await client.from('products').select('id').neq('deleted_at', null);
    expect((deleted.data as Array<{ id: string }>).map((r) => r.id)).toEqual(['b']);
  });
});

describe('fake helper gap (3) — or() keeps quoted commas (and dots) inside values', () => {
  it('a quoted comma value matches exactly that row', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const hit = await client
      .from('products')
      .select('id')
      .or('name.eq."Acme, Inc."');
    expect((hit.data as Array<{ id: string }>).map((r) => r.id)).toEqual(['a']);
  });

  it('unquoted commas still separate conditions', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const hit = await client.from('products').select('id').or('name.eq.Beta,name.eq.Gamma');
    expect((hit.data as Array<{ id: string }>).map((r) => r.id)).toEqual(['b', 'c']);
  });

  it('a quoted value containing dots survives the column/op split', async () => {
    const client = createFakeSupabaseClient({
      products: [{ id: 'd', name: 'v1.2.3', brand: 'Acme', price: 5 }],
    });
    const hit = await client.from('products').select('id').or('name.eq."v1.2.3"');
    expect((hit.data as Array<{ id: string }>).map((r) => r.id)).toEqual(['d']);
  });

  it("or() with is(null) matches a missing key too", async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const hit = await client.from('products').select('id').or('deleted_at.is.null');
    expect((hit.data as Array<{ id: string }>).map((r) => r.id)).toEqual(['a', 'c']);
  });
});

describe('fake helper gap (4) — LIKE %/_ match newlines', () => {
  it("ilike '%line%' matches a value with a newline inside", async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const hit = await client.from('products').select('id').ilike('notes', '%line1%line2%');
    expect((hit.data as Array<{ id: string }>).map((r) => r.id)).toEqual(['a']);
  });

  it("like 'a_b' matches 'a\\nb' (underscore is one char, newline included)", async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const hit = await client.from('products').select('id').like('notes', 'a_b');
    expect((hit.data as Array<{ id: string }>).map((r) => r.id)).toEqual(['c']);
  });

  it("like 'a%b' matches 'a\\nb' (percent spans the newline)", async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const hit = await client.from('products').select('id').like('notes', 'a%b');
    expect((hit.data as Array<{ id: string }>).map((r) => r.id)).toEqual(['c']);
  });
});

describe("fake helper gap (5) — count 'planned'/'estimated' returns the exact in-memory count", () => {
  it.each(['exact', 'planned', 'estimated'] as const)(
    "count '%s' returns the filtered pre-pagination count",
    async (mode) => {
      const client = createFakeSupabaseClient({ products: ROWS });
      const res = await client
        .from('products')
        .select('*', { count: mode })
        .eq('brand', 'Acme')
        .limit(1);
      // 2 Acme rows, paginated to 1 — count stays pre-pagination.
      expect(res.count).toBe(2);
      expect((res.data as unknown[]).length).toBe(1);
    }
  );

  it('no count option still returns count null', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const res = await client.from('products').select('*').eq('brand', 'Acme');
    expect(res.count).toBeNull();
  });
});
