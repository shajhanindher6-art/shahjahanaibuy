/**
 * Overnight B3 (H-2, queue only) — the worker queue's own
 * best-effort Supabase writes never silently fall back to the
 * anon key: `getServiceRoleClient()` in lib/workers/queue.ts
 * returns null when SUPABASE_SERVICE_ROLE_KEY is not configured,
 * and each caller fails loud (warn + skip) instead of building
 * an anon client that RLS would silently drop.
 *
 * Pinned here:
 * - queue.ts contains no `?? env.supabaseAnonKey` fallback;
 * - a dead-lettered job's best-effort persistence is marked
 *   'failed' WITHOUT ever calling createClient when no service
 *   key is configured (the test env has none — see
 *   tests/compare-prices.test.ts, which pins the key as unset).
 *
 * NOTE — H-2 is STOPPED for lib/workers/processors.ts and
 * services/pipeline/ingestion.ts: their existing tests run with
 * a mocked createClient and no service key set, so a fail-loud
 * change there would break them (see the B3 report). Those two
 * call sites keep the anon fallback until the test env question
 * is resolved by the owner; this file covers only queue.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const queueState = vi.hoisted(() => ({
  createClientCalls: [] as Array<{ url: string; key: string }>,
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: (url: string, key: string) => {
    queueState.createClientCalls.push({ url, key });
    return { from: () => ({}) };
  },
}));

import { getQueue, getDeadLetterQueue } from '@/lib/workers/queue';

async function waitForPersisted(): Promise<void> {
  // persistDeadLetterEntryBestEffort is fire-and-forget; poll
  // briefly for the DLQ entry's `persisted` flag to settle.
  for (let i = 0; i < 50; i++) {
    const entries = getDeadLetterQueue();
    if (entries.length > 0 && entries[entries.length - 1].persisted !== 'pending') return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('worker queue service client (B3 H-2, queue only)', () => {
  it('queue.ts has no anon-key fallback left', () => {
    const src = readFileSync(`${process.cwd()}/lib/workers/queue.ts`, 'utf8');
    expect(src).not.toContain('?? env.supabaseAnonKey');
    expect(src).not.toContain('env.supabaseAnonKey');
    expect(src).toContain('getServiceRoleClient');
    expect(src).toContain('SUPABASE_SERVICE_ROLE_KEY is not configured');
  });

  it('a dead-lettered job is marked failed without ever building a client', async () => {
    queueState.createClientCalls = [];
    const before = getDeadLetterQueue().length;
    const jobId = await getQueue().enqueue({
      type: 'dlq-test-no-service-key' as never,
      data: { probe: true },
    });
    const entries = getDeadLetterQueue();
    expect(entries.length).toBeGreaterThan(before);
    const entry = entries.find((e) => e.id === jobId);
    expect(entry).toBeDefined();
    expect(entry?.error).toContain('No processor registered');

    await waitForPersisted();
    // No service key in the test env: the durable write is
    // skipped and marked failed — loud, not silent.
    expect(entry?.persisted).toBe('failed');
    // And no Supabase client was ever built (no anon fallback).
    expect(queueState.createClientCalls).toHaveLength(0);
  });
});
