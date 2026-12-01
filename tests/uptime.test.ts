import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeUptimePercent,
  maybeAutoPromoteUptimeIncident,
  runUptimeCheck,
  shouldAutoPromoteIncident,
  summarizeUptime,
  uptimeIncidentTitle,
  UPTIME_INCIDENT_AUTO_PROMOTE_FAILURES,
  type UptimeCheckRow,
} from '@/lib/uptime';
import { buildStatusSummary } from '@/lib/status';
import {
  createOptimisticState,
  optimisticAlertToggle,
  optimisticListAdd,
  optimisticListRemove,
  optimisticWishlistToggle,
} from '@/lib/optimistic';

function check(partial: Partial<UptimeCheckRow> & { ok: boolean }): UptimeCheckRow {
  return {
    checked_at: '2026-11-10T08:00:00.000Z',
    target_url: 'https://shahjahanaibuy-b1zp.vercel.app/',
    status_code: 200,
    response_ms: 120,
    error: null,
    source: 'in-app',
    ...partial,
  };
}

describe('computeUptimePercent', () => {
  it('returns null with zero checks — never an invented 100%', () => {
    expect(computeUptimePercent([])).toBeNull();
  });

  it('computes one-decimal uptime from recorded checks', () => {
    expect(computeUptimePercent([check({ ok: true }), check({ ok: true }), check({ ok: false })])).toBe(66.7);
    expect(computeUptimePercent([check({ ok: true }), check({ ok: true })])).toBe(100);
  });
});

describe('summarizeUptime', () => {
  const now = new Date('2026-11-10T12:00:00.000Z');

  it('reports hasData false and null percent before any checks', () => {
    const summary = summarizeUptime([], 90, now);
    expect(summary.hasData).toBe(false);
    expect(summary.uptimePercent).toBeNull();
    expect(summary.totalChecks).toBe(0);
    expect(summary.firstCheckAt).toBeNull();
  });

  it('ignores checks older than the window', () => {
    const summary = summarizeUptime(
      [
        check({ ok: false, checked_at: '2026-07-01T08:00:00.000Z' }), // > 90 days old
        check({ ok: true, checked_at: '2026-11-10T08:00:00.000Z' }),
      ],
      90,
      now
    );
    expect(summary.totalChecks).toBe(1);
    expect(summary.uptimePercent).toBe(100);
    expect(summary.firstCheckAt).toBe('2026-11-10T08:00:00.000Z');
  });
});

describe('runUptimeCheck', () => {
  it('marks 2xx as up with status and timing', async () => {
    // Phase 4 (test quality): a real Response, not `{ status } as
    // Response` — the fake has no .ok/.text()/.json(), so the first
    // production change that reads one would throw in test but
    // work live. Also pins that fetch was actually called.
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const result = await runUptimeCheck('https://example.com/', fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://example.com/',
      expect.objectContaining({ method: 'GET' })
    );
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.error).toBeNull();
    expect(result.responseMs).not.toBeNull();
  });

  it('marks 500 as down and records the HTTP status as the error', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 500 }));
    const result = await runUptimeCheck('https://example.com/', fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://example.com/',
      expect.objectContaining({ method: 'GET' })
    );
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(500);
    expect(result.error).toBe('HTTP 500');
  });

  it('never throws on a network failure — it records it', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('fetch failed'));
    const result = await runUptimeCheck('https://example.com/', fetchImpl);
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBeNull();
    expect(result.error).toBe('fetch failed');
  });
});

describe('buildStatusSummary', () => {
  const now = new Date('2026-11-10T12:00:00.000Z');

  it('is unknown with no checks and no incidents', () => {
    const summary = buildStatusSummary([], [], 90, now);
    expect(summary.overall).toBe('unknown');
    expect(summary.hasData).toBe(false);
    expect(summary.uptime.uptimePercent).toBeNull();
    expect(summary.message).toContain('No checks recorded yet');
  });

  it('claims no monitoring start date when no check has been recorded (Section 17, Stage H item 5)', () => {
    // The old MONITORING_STARTED_FALLBACK invented "10 November 2026"
    // — a date that went stale by construction. With no checks the
    // honest value is null, and the message carries no date at all.
    const summary = buildStatusSummary([], [], 90, now);
    expect(summary.monitoringStartedAt).toBeNull();
    expect(summary.message).not.toContain('November');
    expect(summary.message).not.toContain('2026');
  });

  it('uses the first recorded check as the monitoring start date', () => {
    const summary = buildStatusSummary([check({ ok: true })], [], 90, now);
    expect(summary.monitoringStartedAt).toBe('2026-11-10T08:00:00.000Z');
  });

  it('is operational when the latest check passed and nothing is open', () => {
    const summary = buildStatusSummary([check({ ok: true })], [], 90, now);
    expect(summary.overall).toBe('operational');
    expect(summary.uptime.uptimePercent).toBe(100);
  });

  it('is outage while an incident is under investigation', () => {
    const summary = buildStatusSummary(
      [check({ ok: false })],
      [
        {
          id: '1',
          started_at: '2026-11-10T09:00:00.000Z',
          resolved_at: null,
          title: 'Homepage errors',
          status: 'investigating',
          description: null,
        },
      ],
      90,
      now
    );
    expect(summary.overall).toBe('outage');
    expect(summary.openIncidents).toHaveLength(1);
  });

  it('is degraded when the last check failed but no incident is open', () => {
    const summary = buildStatusSummary([check({ ok: true }), check({ ok: false })], [], 90, now);
    expect(summary.overall).toBe('degraded');
  });

  it('uses the newest check even when rows arrive newest-first', () => {
    // API/page queries order checks DESC; the oldest (failed) row must
    // not override the newest (passed) one.
    const summary = buildStatusSummary(
      [
        check({ ok: true, checked_at: '2026-11-10T10:00:00.000Z' }),
        check({ ok: false, checked_at: '2026-11-10T08:00:00.000Z' }),
      ],
      [],
      90,
      now
    );
    expect(summary.overall).toBe('operational');
  });
});

describe('optimistic helpers', () => {
  it('wishlist toggle adds then removes, and revert restores', () => {
    const first = optimisticWishlistToggle([], 'p1');
    expect(first.next).toEqual(['p1']);
    expect(first.added).toBe(true);
    expect(first.revert()).toEqual([]);

    const second = optimisticWishlistToggle(['p1', 'p2'], 'p1');
    expect(second.next).toEqual(['p2']);
    expect(second.added).toBe(false);
    expect(second.revert()).toEqual(['p1', 'p2']);
  });

  it('alert toggle behaves the same way', () => {
    const result = optimisticAlertToggle(['a1'], 'a2');
    expect(result.next).toEqual(['a1', 'a2']);
    expect(result.added).toBe(true);
  });

  it('list add is a no-op for duplicates and remove reports what left', () => {
    const added = optimisticListAdd(['x'], 'x');
    expect(added.added).toBe(false);
    expect(added.next).toEqual(['x']);

    const removed = optimisticListRemove(['x', 'y', 'z'], (i) => i === 'y');
    expect(removed.next).toEqual(['x', 'z']);
    expect(removed.removed).toEqual(['y']);
    expect(removed.revert()).toEqual(['x', 'y', 'z']);
  });

  it('createOptimisticState commits confirmed state and rolls back on failure', () => {
    const state = createOptimisticState({ saved: false }, { saved: true });
    expect(state.value).toEqual({ saved: true });
    expect(state.commit({ saved: true })).toEqual({ saved: true });
    expect(state.rollback()).toEqual({ saved: false });
  });
});

describe('incident auto-promotion (M-116)', () => {
  const TARGET = 'https://shahjahanaibuy-b1zp.vercel.app/';

  it('promotes after two consecutive failures, never after one', () => {
    expect(UPTIME_INCIDENT_AUTO_PROMOTE_FAILURES).toBe(2);
    expect(shouldAutoPromoteIncident({ consecutiveFailures: 1, hasOpenIncident: false })).toBe(false);
    expect(shouldAutoPromoteIncident({ consecutiveFailures: 2, hasOpenIncident: false })).toBe(true);
    expect(shouldAutoPromoteIncident({ consecutiveFailures: 3, hasOpenIncident: false })).toBe(true);
  });

  it('never duplicates an already-open incident', () => {
    expect(shouldAutoPromoteIncident({ consecutiveFailures: 2, hasOpenIncident: true })).toBe(false);
    expect(shouldAutoPromoteIncident({ consecutiveFailures: 5, hasOpenIncident: true })).toBe(false);
  });

  it('titles the incident with the target (the dedupe key)', () => {
    expect(uptimeIncidentTitle(TARGET)).toBe(`Uptime check failing: ${TARGET}`);
  });

  it('inserts an investigating incident after two consecutive failures', async () => {
    // The open-incident read resolves through the `is()` chain —
    // the fake above returns the chain object, so patch it to a
    // promise-like shape the helper awaits: rebuild with awaitable.
    const recent = [{ ok: false }, { ok: false }];
    const client = {
      inserts: [] as Array<Record<string, unknown>>,
      from: (table: string) => {
        if (table === 'uptime_checks') {
          return {
            select: () => ({
              eq: () => ({
                order: () => ({ limit: async () => ({ data: recent, error: null }) }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: () => ({
              is: async () => ({ data: [], error: null }),
            }),
          }),
          insert: (row: Record<string, unknown>) => ({
            select: () => ({
              single: async () => {
                client.inserts.push(row);
                return { data: { id: 'incident-1' }, error: null };
              },
            }),
          }),
        };
      },
    };
    const result = await maybeAutoPromoteUptimeIncident(client as never, TARGET);
    expect(result).toEqual({ promoted: true, incidentId: 'incident-1', consecutiveFailures: 2 });
    expect(client.inserts).toHaveLength(1);
    expect(client.inserts[0]).toMatchObject({
      title: `Uptime check failing: ${TARGET}`,
      status: 'investigating',
    });
    expect(String(client.inserts[0].description)).toMatch(/2 consecutive failed/);
  });

  it('does not insert after a single failure (latest check ok breaks the streak)', async () => {
    const client = {
      inserts: [] as Array<Record<string, unknown>>,
      from: (table: string) => {
        if (table === 'uptime_checks') {
          return {
            select: () => ({
              eq: () => ({
                order: () => ({
                  limit: async () => ({ data: [{ ok: false }, { ok: true }], error: null }),
                }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: () => ({ is: async () => ({ data: [], error: null }) }),
          }),
          insert: (row: Record<string, unknown>) => ({
            select: () => ({
              single: async () => {
                client.inserts.push(row);
                return { data: { id: 'incident-1' }, error: null };
              },
            }),
          }),
        };
      },
    };
    const result = await maybeAutoPromoteUptimeIncident(client as never, TARGET);
    expect(result.promoted).toBe(false);
    expect(result.consecutiveFailures).toBe(1);
    expect(client.inserts).toHaveLength(0);
  });

  it('does not insert when an incident is already open for the target', async () => {
    const client = {
      inserts: [] as Array<Record<string, unknown>>,
      from: (table: string) => {
        if (table === 'uptime_checks') {
          return {
            select: () => ({
              eq: () => ({
                order: () => ({
                  limit: async () => ({ data: [{ ok: false }, { ok: false }], error: null }),
                }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            eq: () => ({
              is: async () => ({ data: [{ id: 'open-1', status: 'investigating' }], error: null }),
            }),
          }),
          insert: (row: Record<string, unknown>) => ({
            select: () => ({
              single: async () => {
                client.inserts.push(row);
                return { data: { id: 'incident-1' }, error: null };
              },
            }),
          }),
        };
      },
    };
    const result = await maybeAutoPromoteUptimeIncident(client as never, TARGET);
    expect(result.promoted).toBe(false);
    expect(result.consecutiveFailures).toBe(2);
    expect(client.inserts).toHaveLength(0);
  });

  it('never throws when the tables are missing (032 unapplied)', async () => {
    const client = {
      from: (_table: string) => ({
        select: () => ({
          eq: () => ({
            order: () => ({
              limit: async () => ({ data: null, error: { code: '42P01', message: 'missing' } }),
            }),
          }),
        }),
      }),
    };
    await expect(
      maybeAutoPromoteUptimeIncident(client as never, TARGET)
    ).resolves.toEqual({ promoted: false, incidentId: null, consecutiveFailures: 0 });
  });
});

// ---------------------------------------------------------------------------
// Overnight B3 (H-6) — POST /api/v1/monitoring/uptime/check SSRF guard
// ---------------------------------------------------------------------------
// The handler runs for real (real runUptimeCheck, real guard) with
// only the service client mocked and global fetch stubbed. Literal
// IPs are used throughout so the guard needs no DNS: 8.8.8.8 /
// 8.8.8.9 are public, 127.0.0.1 is private. Cron auth uses a
// test-only CRON_SECRET (≥32 chars, the route's minimum).

const uptimeGuardState = vi.hoisted(() => ({
  inserts: [] as Array<Record<string, unknown>>,
  fetchCalls: [] as Array<string>,
  fetchResponses: new Map<string, Response>(),
  serviceAvailable: true,
}));

vi.mock('@/lib/supabase/service', () => ({
  createSupabaseServiceClient: () => {
    if (!uptimeGuardState.serviceAvailable) return null;
    const chain: Record<string, unknown> = {
      // Awaiting the chain resolves to an empty read (no rows, no
      // error) — what maybeAutoPromoteUptimeIncident reads.
      then: (resolve: (value: unknown) => void) =>
        resolve({ data: [], error: null }),
      // Only the uptime_checks insert uses .single().
      single: async () => ({
        data: { id: 'check-1', checked_at: '2026-11-24T00:00:00.000Z', ok: true },
        error: null,
      }),
      insert: (...args: unknown[]) => {
        uptimeGuardState.inserts.push(args[0] as Record<string, unknown>);
        return chain;
      },
    };
    for (const method of ['select', 'eq', 'order', 'limit', 'is']) {
      chain[method] = (..._args: unknown[]) => chain;
    }
    return { from: (_table: string) => chain };
  },
}));

import { NextRequest } from 'next/server';
import { POST as uptimeCheckPOST } from '@/app/api/v1/monitoring/uptime/check/route';

const TEST_CRON_SECRET = 'test-cron-secret-0123456789abcdef0123456789';
let uptimeIpCounter = 0;

function uptimeCheckRequest(targetUrl: string) {
  uptimeIpCounter += 1;
  return new NextRequest('http://localhost/api/v1/monitoring/uptime/check', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TEST_CRON_SECRET}`,
      'x-real-ip': `203.0.113.${uptimeIpCounter}`,
    },
    body: JSON.stringify({ target_url: targetUrl }),
  });
}

function stubFetchWith(responses: Map<string, Response>) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : input.toString();
    uptimeGuardState.fetchCalls.push(url);
    const res = responses.get(url);
    if (!res) throw new Error(`unexpected fetch: ${url}`);
    return res;
  });
}

describe('POST /api/v1/monitoring/uptime/check — SSRF guard (B3 H-6)', () => {
  const savedCronSecret = process.env.CRON_SECRET;

  beforeAll(() => {
    process.env.CRON_SECRET = TEST_CRON_SECRET;
  });

  afterAll(() => {
    if (savedCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = savedCronSecret;
  });

  beforeEach(() => {
    uptimeGuardState.inserts = [];
    uptimeGuardState.fetchCalls = [];
    uptimeGuardState.fetchResponses = new Map();
    uptimeGuardState.serviceAvailable = true;
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects a private target (400) before any fetch', async () => {
    vi.stubGlobal('fetch', stubFetchWith(new Map()));
    const res = await uptimeCheckPOST(uptimeCheckRequest('http://127.0.0.1/admin'));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('public address');
    expect(uptimeGuardState.fetchCalls).toHaveLength(0);
    expect(uptimeGuardState.inserts).toHaveLength(0);
  });

  it('checks a public literal-IP target and records it up', async () => {
    vi.stubGlobal(
      'fetch',
      stubFetchWith(new Map([['http://8.8.8.8/', new Response(null, { status: 200 })]]))
    );
    const res = await uptimeCheckPOST(uptimeCheckRequest('http://8.8.8.8/'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: { status_code: number; target_url: string };
    };
    expect(body.success).toBe(true);
    expect(body.data.status_code).toBe(200);
    expect(body.data.target_url).toBe('http://8.8.8.8/');
    expect(uptimeGuardState.fetchCalls).toEqual(['http://8.8.8.8/']);
    expect(uptimeGuardState.inserts).toHaveLength(1);
    expect(uptimeGuardState.inserts[0].ok).toBe(true);
  });

  it('follows a redirect to a public address', async () => {
    vi.stubGlobal(
      'fetch',
      stubFetchWith(
        new Map([
          [
            'http://8.8.8.8/start',
            new Response(null, { status: 302, headers: { location: 'http://8.8.8.9/' } }),
          ],
          ['http://8.8.8.9/', new Response(null, { status: 200 })],
        ])
      )
    );
    const res = await uptimeCheckPOST(uptimeCheckRequest('http://8.8.8.8/start'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { status_code: number } };
    expect(body.data.status_code).toBe(200);
    expect(uptimeGuardState.fetchCalls).toEqual([
      'http://8.8.8.8/start',
      'http://8.8.8.9/',
    ]);
  });

  it('records a down check — and never fetches — a redirect to a private address', async () => {
    vi.stubGlobal(
      'fetch',
      stubFetchWith(
        new Map([
          [
            'http://8.8.8.8/start',
            new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } }),
          ],
        ])
      )
    );
    const res = await uptimeCheckPOST(uptimeCheckRequest('http://8.8.8.8/start'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { status_code: number | null } };
    expect(body.data.status_code).toBeNull();
    // The private hop was never fetched.
    expect(uptimeGuardState.fetchCalls).toEqual(['http://8.8.8.8/start']);
    // The failure is recorded as a down check with the guard error.
    expect(uptimeGuardState.inserts).toHaveLength(1);
    expect(uptimeGuardState.inserts[0].ok).toBe(false);
    expect(String(uptimeGuardState.inserts[0].error)).toContain('non-public address');
  });

  it('records a down check after too many redirects', async () => {
    const responses = new Map<string, Response>();
    for (let i = 0; i < 5; i++) {
      responses.set(
        `http://8.8.8.8/hop-${i}`,
        new Response(null, {
          status: 302,
          headers: { location: `http://8.8.8.8/hop-${i + 1}` },
        })
      );
    }
    vi.stubGlobal('fetch', stubFetchWith(responses));
    const res = await uptimeCheckPOST(uptimeCheckRequest('http://8.8.8.8/hop-0'));
    expect(res.status).toBe(200);
    expect(uptimeGuardState.inserts).toHaveLength(1);
    expect(uptimeGuardState.inserts[0].ok).toBe(false);
    expect(String(uptimeGuardState.inserts[0].error)).toContain('redirects too many times');
    // 3 redirects followed (the budget), then the guard stopped.
    expect(uptimeGuardState.fetchCalls).toHaveLength(4);
  });
});
