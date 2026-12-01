/**
 * Cycle 4 (M-90) — durable circuit-breaker state.
 *
 * The register's premise ("no durable breaker store") was half
 * wrong: provider_health (migration 007) already stores
 * consecutive_failures, circuit_opened_at, and status
 * 'circuit_open' — but no fresh instance ever READ it back, so
 * every redeploy started with all breakers closed. Hydration
 * closes that read-side gap: a fresh instance seeds its
 * in-memory breaker from the DB rows before a refresh chain
 * runs, so all instances agree. No new migration is needed.
 */
import { describe, expect, it, beforeEach } from 'vitest';
import {
  PROVIDER_CIRCUIT_BREAKER_COOLDOWN_MS,
  PROVIDER_CIRCUIT_BREAKER_THRESHOLD,
  getProviderBreakerState,
  hydrateProviderBreakers,
  isProviderCircuitOpen,
  resetProviderBreakers,
} from '@/services/monitoring';

type HealthRow = {
  provider_key: string;
  consecutive_failures: number | null;
  circuit_opened_at: string | null;
  status: string | null;
};

function fakeClient(rows: HealthRow[] | null, error: { message: string } | null = null) {
  return {
    from: (_table: string) => ({
      select: (_cols: string) => ({
        gte: (_col: string, _v: number) => ({
          limit: async (_n: number) => ({ data: rows, error }),
        }),
      }),
    }),
  };
}

const NOW = Date.now();

beforeEach(() => {
  resetProviderBreakers();
});

describe('hydrateProviderBreakers (M-90)', () => {
  it('seeds an open breaker from the DB so the guard skips the provider', async () => {
    expect(isProviderCircuitOpen('ebay', NOW)).toBe(false);
    const openedAt = new Date(NOW - 10_000).toISOString();
    const hydrated = await hydrateProviderBreakers(
      fakeClient([
        {
          provider_key: 'ebay',
          consecutive_failures: 7,
          circuit_opened_at: openedAt,
          status: 'circuit_open',
        },
      ]) as never
    );
    expect(hydrated).toBe(1);
    expect(isProviderCircuitOpen('ebay', NOW)).toBe(true);
    const state = getProviderBreakerState('ebay', NOW);
    expect(state.consecutiveFailures).toBe(7);
    expect(state.openedAt).toBe(openedAt);
    expect(state.open).toBe(true);
    expect(state.halfOpen).toBe(false);
  });

  it('hydrates a long-open breaker as half-open (cooldown elapsed, probe allowed)', async () => {
    const openedAt = new Date(
      NOW - PROVIDER_CIRCUIT_BREAKER_COOLDOWN_MS - 1000
    ).toISOString();
    await hydrateProviderBreakers(
      fakeClient([
        {
          provider_key: 'bestbuy',
          consecutive_failures: 5,
          circuit_opened_at: openedAt,
          status: 'circuit_open',
        },
      ]) as never
    );
    const state = getProviderBreakerState('bestbuy', NOW);
    expect(state.open).toBe(false);
    expect(state.halfOpen).toBe(true);
    expect(isProviderCircuitOpen('bestbuy', NOW)).toBe(false);
  });

  it('does not seed healthy providers', async () => {
    const hydrated = await hydrateProviderBreakers(
      fakeClient([
        {
          provider_key: 'walmart',
          consecutive_failures: 2,
          circuit_opened_at: null,
          status: 'healthy',
        },
      ]) as never
    );
    expect(hydrated).toBe(0);
    expect(getProviderBreakerState('walmart', NOW).consecutiveFailures).toBe(0);
  });

  it('treats status circuit_open as open even with a low counter', async () => {
    await hydrateProviderBreakers(
      fakeClient([
        {
          provider_key: 'ebay',
          consecutive_failures: 1,
          circuit_opened_at: new Date(NOW - 1000).toISOString(),
          status: 'circuit_open',
        },
      ]) as never
    );
    expect(isProviderCircuitOpen('ebay', NOW)).toBe(true);
  });

  it('returns 0 and leaves state untouched when the table is missing', async () => {
    const hydrated = await hydrateProviderBreakers(
      fakeClient(null, { message: 'relation does not exist' }) as never
    );
    expect(hydrated).toBe(0);
    expect(isProviderCircuitOpen('ebay', NOW)).toBe(false);
  });

  it('never throws on a throwing client', async () => {
    const throwing = {
      from: () => {
        throw new Error('transport down');
      },
    };
    await expect(hydrateProviderBreakers(throwing as never)).resolves.toBe(0);
  });

  it('keeps the higher failure count when hydrating twice', async () => {
    const rows = (failures: number): HealthRow[] => [
      {
        provider_key: 'ebay',
        consecutive_failures: failures,
        circuit_opened_at: new Date(NOW - 1000).toISOString(),
        status: 'circuit_open',
      },
    ];
    await hydrateProviderBreakers(fakeClient(rows(9)) as never);
    await hydrateProviderBreakers(fakeClient(rows(6)) as never);
    expect(getProviderBreakerState('ebay', NOW).consecutiveFailures).toBe(9);
    expect(PROVIDER_CIRCUIT_BREAKER_THRESHOLD).toBe(5);
  });
});
