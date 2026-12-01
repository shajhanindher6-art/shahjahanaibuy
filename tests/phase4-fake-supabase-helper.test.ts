/**
 * Phase 4 (Audit 4, T4/T5) — tests for the shared filter-faithful
 * fake Supabase client (tests/helpers/fake-supabase.ts).
 *
 * Every behaviour here is a behaviour a production fake got wrong
 * before: filters ignored (countingClient / pipelineFakeClient),
 * maybeSingle errors discarded (the Phase 3 M2 fix), or() never
 * implemented anywhere. If this helper regresses, the tests that
 * use it silently become false positives again — so the helper
 * itself is pinned first.
 */
import { describe, expect, it } from 'vitest';
import { createFakeSupabaseClient } from '@/tests/helpers/fake-supabase';

const ROWS = [
  { id: 'a', name: 'Alpha', brand: 'Acme', price: 10, deleted_at: null },
  { id: 'b', name: 'Beta', brand: 'Acme', price: 20, deleted_at: null },
  { id: 'c', name: 'Gamma', brand: 'Beta', price: 30, deleted_at: '2026-01-01T00:00:00.000Z' },
];

describe('createFakeSupabaseClient — filters', () => {
  it('applies eq / neq / is faithfully', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const acme = await client.from('products').select('*').eq('brand', 'Acme');
    expect((acme.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['a', 'b']);
    const notAcme = await client.from('products').select('*').neq('brand', 'Acme');
    expect((notAcme.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['c']);
    const alive = await client.from('products').select('*').is('deleted_at', null);
    expect((alive.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['a', 'b']);
  });

  it('applies gt / gte / lt / lte and in', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const pricey = await client.from('products').select('*').gt('price', 15);
    expect((pricey.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['b', 'c']);
    const cheap = await client.from('products').select('*').lte('price', 20);
    expect((cheap.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['a', 'b']);
    const picked = await client.from('products').select('*').in('id', ['a', 'c']);
    expect((picked.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['a', 'c']);
  });

  it('applies like / ilike with % wildcards and honours backslash escapes', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const like = await client.from('products').select('*').like('name', 'A%');
    expect((like.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['a']);
    const ilike = await client.from('products').select('*').ilike('name', '%a%');
    expect((ilike.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['a', 'b', 'c']);
    const escaped = await client
      .from('products')
      .select('*')
      .ilike('name', '%\\%%');
    expect(escaped.data).toEqual([]);
  });

  it('applies or() — any condition matching passes the row', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const res = await client
      .from('products')
      .select('*')
      .or('name.eq.Alpha,brand.eq.Beta');
    expect((res.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['a', 'c']);
  });

  it('applies order / limit / range and returns the exact count', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const page = await client
      .from('products')
      .select('*', { count: 'exact' })
      .order('price', { ascending: false })
      .range(0, 1);
    expect((page.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['c', 'b']);
    expect(page.count).toBe(3);
    const limited = await client.from('products').select('*').order('price').limit(1);
    expect((limited.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['a']);
  });
});

describe('createFakeSupabaseClient — single-row semantics', () => {
  it('maybeSingle: 0 rows → null, 1 row → the row, >1 → PGRST116', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const none = await client.from('products').select('*').eq('id', 'zzz').maybeSingle();
    expect(none.data).toBeNull();
    expect(none.error).toBeNull();
    const one = await client.from('products').select('*').eq('id', 'a').maybeSingle();
    expect((one.data as { id: string }).id).toBe('a');
    const many = await client.from('products').select('*').eq('brand', 'Acme').maybeSingle();
    expect(many.data).toBeNull();
    expect(many.error?.code).toBe('PGRST116');
  });

  it('single: 0 or >1 rows → PGRST116', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const none = await client.from('products').select('*').eq('id', 'zzz').single();
    expect(none.error?.code).toBe('PGRST116');
    const many = await client.from('products').select('*').eq('brand', 'Acme').single();
    expect(many.error?.code).toBe('PGRST116');
  });
});

describe('createFakeSupabaseClient — mutable store + writes', () => {
  it('an insert is visible to a later select in the same test', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    await client.from('products').insert({ id: 'd', name: 'Delta', brand: 'Acme', price: 40, deleted_at: null });
    const all = await client.from('products').select('*').eq('brand', 'Acme');
    expect((all.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['a', 'b', 'd']);
    expect(client.inserts).toHaveLength(1);
    expect(client.inserts[0].table).toBe('products');
  });

  it('update applies only to filtered rows and is recorded', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    const res = await client.from('products').update({ price: 99 }).eq('brand', 'Acme');
    expect((res.data as unknown[])).toHaveLength(2);
    const after = await client.from('products').select('*').eq('id', 'a');
    expect(((after.data as unknown[])[0] as { price: number }).price).toBe(99);
    const untouched = await client.from('products').select('*').eq('id', 'c');
    expect(((untouched.data as unknown[])[0] as { price: number }).price).toBe(30);
    expect(client.updates).toHaveLength(1);
    expect(client.updates[0].patch).toEqual({ price: 99 });
  });

  it('delete removes only filtered rows and is recorded', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    await client.from('products').delete().eq('brand', 'Acme');
    const remaining = await client.from('products').select('*');
    expect((remaining.data as unknown[]).map((r) => (r as { id: string }).id)).toEqual(['c']);
    expect(client.deletes).toHaveLength(1);
  });

  it('failOn makes a table resolve an error; clearFailures restores it', async () => {
    const client = createFakeSupabaseClient({ products: ROWS });
    client.failOn('products', { code: '42P01', message: 'relation "products" does not exist' });
    const failed = await client.from('products').select('*');
    expect(failed.error?.code).toBe('42P01');
    client.clearFailures();
    const ok = await client.from('products').select('*');
    expect(ok.error).toBeNull();
    expect((ok.data as unknown[])).toHaveLength(3);
  });
});
