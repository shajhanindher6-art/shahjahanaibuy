/**
 * Phase 4 (G1) — refresh-route wiring for the Best Buy link step.
 *
 * The route wires `linkBestBuySources` as a Wave-A step AFTER the
 * pipeline step and BEFORE `buildRefreshSharedReads`, with NO
 * `isFailed` predicate (not-configured / retailer-missing /
 * budget-exhausted are honest skips, never run failures), reported
 * in `steps` + the response, present in the chain-retry rerun
 * switch, and NEVER contributing to `livePricesFetched` (it writes
 * sources, not prices).
 *
 * Every other step is mocked at the module boundary with zero
 * results; the link step is the only controllable one. The fake
 * Supabase client only needs to satisfy the run guard
 * (price_refresh_runs read + insert), `buildRefreshSharedReads`
 * (empty alert/wishlist/guest reads) and `finishRefreshRun`
 * (update). No DB, no network, no real key.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  callOrder: [] as string[],
  linkBestBuySources: vi.fn(),
  refreshEbayPrices: vi.fn(),
  refreshPricesViaPipeline: vi.fn(),
  refreshTrackedPrices: vi.fn(),
  recordAvailabilitySnapshots: vi.fn(),
  cleanupExpiredAlerts: vi.fn(),
  checkPriceAlerts: vi.fn(),
  runHunts: vi.fn(),
  generateWeeklyDigests: vi.fn(),
  processNotificationQueue: vi.fn(),
  checkGuestEmailAlerts: vi.fn(),
  drainGuestNotificationQueue: vi.fn(),
  notifySavedSearchMatches: vi.fn(),
  resolvePendingPredictionOutcomes: vi.fn(),
}));

const ZERO_EBAY = {
  status: 'unavailable',
  checked: 0,
  updated: 0,
  inserted: 0,
  skippedMismatch: 0,
  skippedNoListing: 0,
  skippedUnknownCurrency: 0,
  skippedUnknownCurrencyCurrencies: [],
  failed: 0,
  budgetExhausted: false,
  budgetRefunded: 0,
  historyNote: 'eBay prices are recorded as price history points only when a live Browse response is fetched.',
  products: [],
};

vi.mock('@/services/bestbuy-source-link', () => ({
  linkBestBuySources: mocks.linkBestBuySources,
}));
vi.mock('@/services/ebay-refresh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/ebay-refresh')>();
  return { ...actual, refreshEbayPrices: mocks.refreshEbayPrices };
});
vi.mock('@/services/pipeline-refresh', () => ({
  refreshPricesViaPipeline: mocks.refreshPricesViaPipeline,
}));
vi.mock('@/services/price-refresh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/price-refresh')>();
  return {
    ...actual,
    refreshTrackedPrices: mocks.refreshTrackedPrices,
    recordAvailabilitySnapshots: mocks.recordAvailabilitySnapshots,
  };
});
vi.mock('@/services/alert-checker', () => ({
  checkPriceAlerts: mocks.checkPriceAlerts,
}));
vi.mock('@/services/guest-alerts', () => ({
  checkGuestEmailAlerts: mocks.checkGuestEmailAlerts,
  drainGuestNotificationQueue: mocks.drainGuestNotificationQueue,
}));
vi.mock('@/services/saved-searches', () => ({
  notifySavedSearchMatches: mocks.notifySavedSearchMatches,
}));
vi.mock('@/services/prediction-outcomes', () => ({
  resolvePendingPredictionOutcomes: mocks.resolvePendingPredictionOutcomes,
}));
vi.mock('@/services/notifications', () => ({
  generateWeeklyDigestsForPremiumUsers: mocks.generateWeeklyDigests,
}));
vi.mock('@/lib/agent-hunt', () => ({
  runHuntsForConsentedUsers: mocks.runHunts,
}));
vi.mock('@/services/notification-dispatch', () => ({
  processNotificationQueue: mocks.processNotificationQueue,
}));
vi.mock('@/services/alert-expiry', () => ({
  cleanupExpiredAlerts: mocks.cleanupExpiredAlerts,
}));

// --- Minimal fake Supabase: guard read + insert, shared reads, finish ---
const fakeClient = {
  from: (_table: string) => {
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.eq = () => chain;
    chain.order = () => chain;
    chain.limit = () => chain;
    chain.in = () => chain;
    chain.is = () => chain;
    chain.insert = () => chain;
    chain.update = () => chain;
    chain.single = async () => ({ data: { id: 'run-1' }, error: null });
    chain.maybeSingle = async () => ({ data: null, error: null });
    chain.then = (resolve: (v: unknown) => void) => {
      resolve({ data: [], error: null });
    };
    return chain;
  },
};

vi.mock('@/lib/supabase/service', () => ({
  createSupabaseServiceClient: () => fakeClient,
}));

// Imported after the mocks so the route uses them.
import { POST as refreshPOST } from '@/app/api/v1/prices/refresh/route';

function refreshRequest(ip: string): NextRequest {
  return new NextRequest('http://localhost/api/v1/prices/refresh', {
    method: 'POST',
    headers: { authorization: 'Bearer cron-test-token-0123456789abcdefgh', 'x-real-ip': ip },
  });
}

const LINK_OK = {
  status: 'ok',
  checked: 2,
  linked: 1,
  alreadyLinked: 0,
  skippedNoMatch: 1,
  skippedReview: 0,
  failed: 0,
  budgetExhausted: false,
  products: [
    { productId: 'p-a', slug: 'a-phone', outcome: 'linked', sku: '6413523' },
    { productId: 'p-b', slug: 'b-phone', outcome: 'skipped-no-match' },
  ],
};

function resetAllMocks(): void {
  mocks.callOrder.length = 0;
  mocks.refreshEbayPrices.mockReset();
  mocks.refreshPricesViaPipeline.mockReset();
  mocks.refreshTrackedPrices.mockReset();
  mocks.recordAvailabilitySnapshots.mockReset();
  mocks.cleanupExpiredAlerts.mockReset();
  mocks.checkPriceAlerts.mockReset();
  mocks.runHunts.mockReset();
  mocks.generateWeeklyDigests.mockReset();
  mocks.processNotificationQueue.mockReset();
  mocks.checkGuestEmailAlerts.mockReset();
  mocks.drainGuestNotificationQueue.mockReset();
  mocks.notifySavedSearchMatches.mockReset();
  mocks.resolvePendingPredictionOutcomes.mockReset();
  mocks.linkBestBuySources.mockReset();

  mocks.refreshEbayPrices.mockImplementation(async () => {
    mocks.callOrder.push('ebay');
    return { ...ZERO_EBAY };
  });
  mocks.refreshPricesViaPipeline.mockImplementation(async () => {
    mocks.callOrder.push('pipeline');
    return { available: false, reason: 'no-available-provider', checked: 0, refreshed: 0, failed: 0, errors: [] };
  });
  mocks.linkBestBuySources.mockImplementation(async () => {
    mocks.callOrder.push('bestbuySources');
    return { ...LINK_OK };
  });
  mocks.refreshTrackedPrices.mockImplementation(async () => {
    mocks.callOrder.push('refresh');
    return { tracked: 0, inserted: 0, unchanged: 0, skippedNoRetailer: 0, skippedNoPrice: 0, failed: 0, currencyAssumedUsd: 0, nonUsdCurrencies: [], loadFailed: false, staleFlipped: 0, suspiciousPriceChanges: 0 };
  });
  mocks.recordAvailabilitySnapshots.mockImplementation(async () => {
    mocks.callOrder.push('stock');
    return { tracked: 0, recorded: 0, unchanged: 0, failed: 0, backInStock: [], loadFailed: false };
  });
  mocks.cleanupExpiredAlerts.mockImplementation(async () => {
    mocks.callOrder.push('alertExpiry');
    return { alertsDeactivated: 0, guestAlertsDeactivated: 0 };
  });
  mocks.checkPriceAlerts.mockImplementation(async () => {
    mocks.callOrder.push('alerts');
    return { checked: 0, triggered: 0, queued: 0, skippedDuplicate: 0, skippedOptedOut: 0, skippedStale: 0, failed: 0, wishlistChecked: 0, wishlistTriggered: 0, wishlistQueued: 0, skippedExpired: 0 };
  });
  mocks.runHunts.mockImplementation(async () => {
    mocks.callOrder.push('hunts');
    return { usersChecked: 0, huntsRun: 0, matchesCreated: 0, huntsEnabled: false };
  });
  mocks.generateWeeklyDigests.mockImplementation(async () => {
    mocks.callOrder.push('digest');
    return { due: false, generated: 0, failed: 0, total: 0 };
  });
  mocks.processNotificationQueue.mockImplementation(async () => {
    mocks.callOrder.push('notifications');
    return { processed: 0, sent: 0, failed: 0, partial: 0 };
  });
  mocks.checkGuestEmailAlerts.mockImplementation(async () => {
    mocks.callOrder.push('guestAlerts');
    return { checked: 0, triggered: 0, queued: 0, pushSent: 0, pushFailed: 0, failed: 0, skippedStale: 0 };
  });
  mocks.drainGuestNotificationQueue.mockImplementation(async () => {
    mocks.callOrder.push('guestEmail');
    return { processed: 0, sent: 0, failed: 0, pendingNoProvider: 0 };
  });
  mocks.notifySavedSearchMatches.mockImplementation(async () => {
    mocks.callOrder.push('savedSearches');
    return { ok: true, searchesChecked: 0, notified: 0 };
  });
  mocks.resolvePendingPredictionOutcomes.mockImplementation(async () => {
    mocks.callOrder.push('outcomes');
    return { ok: true, checked: 0, resolved: 0, stillPending: 0, failed: 0 };
  });
}

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-test-token-0123456789abcdefgh';
  resetAllMocks();
});

afterEach(() => {
  delete process.env.CRON_SECRET;
});

type RefreshBody = {
  success: boolean;
  data: {
    skipped: boolean;
    status: string;
    livePricesFetched: number;
    bestbuySources: Record<string, unknown>;
    steps: Record<string, { status: string; counts?: Record<string, number>; attempts?: number }>;
    chainRetry: { attempted: boolean; retriedSteps: string[]; recoveredSteps: string[]; stillFailedSteps: string[] };
  };
};

describe('Phase 4 (G1) — refresh route Best Buy link wiring', () => {
  it('invokes linkBestBuySources after pipeline, reports it in steps, and it adds no live prices', async () => {
    const res = await refreshPOST(refreshRequest('203.0.113.21'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as RefreshBody;
    expect(body.success).toBe(true);
    expect(body.data.skipped).toBe(false);

    const order = mocks.callOrder;
    expect(order.indexOf('pipeline')).toBeGreaterThan(order.indexOf('ebay'));
    expect(order.indexOf('bestbuySources')).toBeGreaterThan(order.indexOf('pipeline'));
    expect(order.indexOf('bestbuySources')).toBeLessThan(order.indexOf('refresh'));

    expect(body.data.bestbuySources).toMatchObject({ status: 'ok', checked: 2, linked: 1 });
    expect(body.data.steps.bestbuySources?.status).toBe('ok');
    expect(body.data.steps.bestbuySources?.counts).toEqual({
      processed: 2,
      succeeded: 1,
      failed: 0,
      skipped: 1,
    });
    // The link step writes SOURCES, not prices: one linked SKU
    // must not inflate the live-price count.
    expect(body.data.livePricesFetched).toBe(0);
  });

  it('a not-configured link step does not fail the run', async () => {
    mocks.linkBestBuySources.mockImplementation(async () => {
      mocks.callOrder.push('bestbuySources');
      return {
        status: 'not-configured',
        checked: 0,
        linked: 0,
        alreadyLinked: 0,
        skippedNoMatch: 0,
        skippedReview: 0,
        failed: 0,
        budgetExhausted: false,
        error: 'Best Buy is not configured (BESTBUY_API_KEY missing) — no search ran, nothing linked',
        products: [],
      };
    });
    const res = await refreshPOST(refreshRequest('203.0.113.22'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as RefreshBody;
    expect(body.data.skipped).toBe(false);
    expect(body.data.steps.bestbuySources?.status).toBe('ok');
    expect(body.data.bestbuySources.status).toBe('not-configured');
    // No failed steps, no live prices: the honest status is
    // completed_no_live_source, never completed_with_failures.
    expect(body.data.status).toBe('completed_no_live_source');
    expect(body.data.chainRetry.attempted).toBe(false);
  });

  it('a throwing link step is retried via the rerun switch and the retried outcome wins', async () => {
    let calls = 0;
    mocks.linkBestBuySources.mockImplementation(async () => {
      calls += 1;
      mocks.callOrder.push('bestbuySources');
      if (calls === 1) throw new Error('link step exploded (test)');
      return { ...LINK_OK };
    });
    const res = await refreshPOST(refreshRequest('203.0.113.23'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as RefreshBody;
    expect(calls).toBe(2);
    expect(body.data.chainRetry.attempted).toBe(true);
    expect(body.data.chainRetry.retriedSteps).toContain('bestbuySources');
    expect(body.data.chainRetry.recoveredSteps).toContain('bestbuySources');
    expect(body.data.chainRetry.stillFailedSteps).not.toContain('bestbuySources');
    // The final outcome is the RETRIED one, not the zero fallback.
    expect(body.data.steps.bestbuySources?.status).toBe('ok');
    expect(body.data.steps.bestbuySources?.attempts).toBe(2);
    expect(body.data.bestbuySources.linked).toBe(1);
  });
});
