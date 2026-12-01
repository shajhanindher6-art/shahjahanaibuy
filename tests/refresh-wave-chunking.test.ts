/**
 * Cycle 4 (M-88) — wave-scoped (chunked) refresh runs.
 *
 * The 14-step refresh chain is split into waves so no single
 * invocation has to fit under the 60s Vercel Hobby cap:
 * `?waves=a,c` runs only the named waves, and each wave records
 * a resumable cursor (completed waves + next wave) on the run
 * row (migration 076) and in the response.
 */
import { describe, expect, it } from 'vitest';
import {
  parseRefreshWaveSelection,
  REFRESH_WAVES,
  REFRESH_WAVE_ORDER,
  skippedRefreshStep,
  updateRefreshRunCursor,
  type RefreshRunCursor,
} from '@/services/refresh-run';

describe('parseRefreshWaveSelection', () => {
  it('selects all waves when no param is given', () => {
    expect(parseRefreshWaveSelection(null)).toEqual({ waves: ['a', 'b', 'c', 'd', 'e'] });
    expect(parseRefreshWaveSelection(new URLSearchParams(''))).toEqual({
      waves: ['a', 'b', 'c', 'd', 'e'],
    });
    expect(parseRefreshWaveSelection(new URLSearchParams('waves='))).toEqual({
      waves: ['a', 'b', 'c', 'd', 'e'],
    });
  });

  it('parses a subset in chain order, deduped and case-insensitive', () => {
    expect(parseRefreshWaveSelection(new URLSearchParams('waves=c,a'))).toEqual({
      waves: ['a', 'c'],
    });
    expect(parseRefreshWaveSelection(new URLSearchParams('waves=E, b ,b'))).toEqual({
      waves: ['b', 'e'],
    });
  });

  it('rejects unknown letters with a 400-ready error', () => {
    const result = parseRefreshWaveSelection(new URLSearchParams('waves=a,z'));
    expect(result).toHaveProperty('error');
    expect((result as { error: string }).error).toMatch(/Unknown refresh wave/);
    expect((result as { error: string }).error).toMatch(/z/);
  });

  it('covers every refresh step exactly once across the waves', () => {
    const all = REFRESH_WAVE_ORDER.flatMap((w) => [...REFRESH_WAVES[w]]);
    expect(all).toHaveLength(14);
    expect(new Set(all).size).toBe(14);
    expect(all).toContain('ebay');
    expect(all).toContain('guestEmail');
  });
});

describe('skippedRefreshStep', () => {
  it('builds a skipped outcome carrying the zero fallback and the reason', () => {
    const outcome = skippedRefreshStep({ tracked: 0 }, 'Wave b not selected');
    expect(outcome.status).toBe('skipped');
    expect(outcome.result).toEqual({ tracked: 0 });
    expect(outcome.error).toBe('Wave b not selected');
  });
});

describe('updateRefreshRunCursor', () => {
  const cursor: RefreshRunCursor = {
    completedWaves: ['a'],
    nextWave: 'b',
    updatedAt: '2026-11-23T21:00:00.000Z',
  };

  function fakeClient(
    updateImpl: (values: Record<string, unknown>) => Promise<{ error: unknown }>
  ) {
    const calls: Array<{ table: string; values: Record<string, unknown>; id: string }> = [];
    return {
      calls,
      client: {
        from: (table: string) => ({
          update: (values: Record<string, unknown>) => ({
            eq: async (_col: string, id: string) => {
              calls.push({ table, values, id });
              return updateImpl(values);
            },
          }),
        }),
      },
    };
  }

  it('writes the cursor jsonb to the run row', async () => {
    const fake = fakeClient(async () => ({ error: null }));
    await updateRefreshRunCursor(fake.client as never, 'run-1', cursor);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({
      table: 'price_refresh_runs',
      id: 'run-1',
      values: { cursor },
    });
  });

  it('is a no-op without a run id (040 unapplied)', async () => {
    const fake = fakeClient(async () => ({ error: null }));
    await updateRefreshRunCursor(fake.client as never, null, cursor);
    expect(fake.calls).toHaveLength(0);
  });

  it('swallows a missing-table error (040 unapplied) without throwing', async () => {
    const fake = fakeClient(async () => ({
      error: { code: '42P01', message: 'relation does not exist' },
    }));
    await expect(
      updateRefreshRunCursor(fake.client as never, 'run-1', cursor)
    ).resolves.toBeUndefined();
    expect(fake.calls).toHaveLength(1);
  });

  it('swallows a missing-column error (076 unapplied) without throwing', async () => {
    const fake = fakeClient(async () => ({
      error: { code: '42703', message: 'column "cursor" does not exist' },
    }));
    await expect(
      updateRefreshRunCursor(fake.client as never, 'run-1', cursor)
    ).resolves.toBeUndefined();
  });

  it('swallows a throwing client without failing the refresh', async () => {
    const throwing = {
      from: () => ({
        update: () => ({
          eq: async () => {
            throw new Error('transport down');
          },
        }),
      }),
    };
    await expect(
      updateRefreshRunCursor(throwing as never, 'run-1', cursor)
    ).resolves.toBeUndefined();
  });
});
