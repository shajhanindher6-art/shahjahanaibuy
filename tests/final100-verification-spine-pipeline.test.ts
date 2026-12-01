/**
 * FINAL 100% Product & Real Data Completion — W1 verification spine,
 * pipeline leg (F-P0-02).
 *
 * The pipeline refresh leg (`refreshPricesViaPipeline`) re-fetches
 * through the `price.refresh` processor. When the processor saved
 * a validated provider response, the PRODUCTS row itself must be
 * re-verified — the same live check that moves `data_freshness`
 * must also move the verification stamp. Serial vitest only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  processor: vi.fn(),
  getAvailable: vi.fn(() => [{ key: 'csv' }]),
}));

vi.mock('@/services/providers', () => ({
  getProviderRegistry: () => ({
    getAvailable: mocks.getAvailable,
    getAll: () => [],
  }),
}));

vi.mock('@/lib/workers/processors', () => ({
  processors: {
    'price.refresh': (...args: unknown[]) => mocks.processor(...args),
  },
}));

import { refreshPricesViaPipeline } from '@/services/pipeline-refresh';
import { createFakeSupabaseClient } from '@/tests/helpers/fake-supabase';

type FakeRow = Record<string, unknown>;

// Phase 3 (G10): the fetch time the mocked processor reports —
// the stamp must carry exactly this, never the processing time.
const FETCHED_AT = new Date().toISOString();

/**
 * Phase 4 (test quality, G): the old pipelineFakeClient ignored
 * every filter (its chain methods were no-ops returning all rows)
 * and never mutated its row store — so the gate read a STALE
 * seed row no matter what the refresh wrote. That hid a real
 * failure: after the H1/H2 gate fixes the seed row (no
 * last_synced_at, no price_source) is REFUSED by the gate, and
 * the "stamps verified" test was already failing. The seed below
 * is now what a real post-fetch row looks like (the G2 writer
 * writes price_source 'merchant-feed' + last_synced_at on every
 * fetch), and the client is the shared filter-faithful fake, so
 * a future seed/code drift fails loudly instead of passing on a
 * filter-blind read.
 */
function pipelineFakeClient(opts: { failVerificationUpdate?: boolean; secondProduct?: boolean } = {}) {
  const checkedAt = new Date().toISOString();
  const products: Array<Record<string, unknown>> = [
    {
      id: 'p-1',
      slug: 'macbook-air-13',
      name: 'MacBook Air 13',
      brand: 'Apple',
      gtin: '719192194052',
      image_url: 'https://example.com/macbook.jpg',
      next_refresh_at: '2026-11-01T00:00:00.000Z',
      status: 'published',
      deleted_at: null,
    },
  ];
  if (opts.secondProduct) {
    // Due, but its processor throws — no merchant rows needed,
    // the failure happens before any gate read or stamp.
    products.push({
      id: 'p-2',
      slug: 'dell-xps-13',
      name: 'Dell XPS 13',
      brand: 'Dell',
      gtin: '0884116270236',
      image_url: null,
      next_refresh_at: '2026-11-01T01:00:00.000Z',
      status: 'published',
      deleted_at: null,
    });
  }
  const client = createFakeSupabaseClient({
    products,
    merchant_products: [
      {
        product_id: 'p-1',
        merchant_id: 'm-1',
        merchant_sku: '123456789',
        price: 999,
        currency_id: 'c-1',
        url: 'https://www.ebay.com/itm/123456789',
        price_source: 'merchant-feed',
        last_synced_at: checkedAt,
        updated_at: checkedAt,
        deleted_at: null,
      },
    ],
    merchants: [{ id: 'm-1', slug: 'ebay' }],
    currencies: [{ id: 'c-1', code: 'USD' }],
  });
  if (opts.failVerificationUpdate) {
    client.failUpdateOn(
      'products',
      (patch) => 'price_verification_status' in patch,
      { code: '42703', message: 'column does not exist' }
    );
  }
  return client;
}

describe('F-P0-02 refreshPricesViaPipeline — the products-row rollup', () => {
  beforeEach(() => {
    mocks.processor.mockReset();
    // Phase 3 (G10): the processor now carries the real fetch
    // time on the JobResult — the stamp must use it.
    mocks.processor.mockResolvedValue({ success: true, processed: 1, fetchedAt: FETCHED_AT });
  });

  it('a successful provider re-fetch stamps the PRODUCTS row verified', async () => {
    const client = pipelineFakeClient();
    const r = await refreshPricesViaPipeline(client as never);
    expect(r.available).toBe(true);
    expect(r.checked).toBe(1);
    expect(r.refreshed).toBe(1);
    expect(r.failed).toBe(0);
    const freshnessStamp = client.updates.find((u) => 'data_freshness' in u.patch);
    expect(freshnessStamp).toBeDefined();
    const verificationStamp = client.updates.find(
      (u) => u.patch.price_verification_status === 'verified'
    );
    expect(verificationStamp).toBeDefined();
    expect(verificationStamp?.table).toBe('products');
    expect(typeof verificationStamp?.patch.price_verified_at).toBe('string');
    expect(
      Number.isFinite(new Date(verificationStamp?.patch.price_verified_at as string).getTime())
    ).toBe(true);
    // Phase 3 (G10): the stamp carries the fetch time, never "now".
    expect(verificationStamp?.patch.price_verified_at).toBe(FETCHED_AT);
  });

  it('a job result without fetchedAt stamps nothing (fail-closed)', async () => {
    mocks.processor.mockResolvedValue({ success: true, processed: 1 });
    const client = pipelineFakeClient();
    const r = await refreshPricesViaPipeline(client as never);
    expect(r.refreshed).toBe(1);
    expect(r.failed).toBe(0);
    // The freshness stamp still moves (a live check happened);
    // the VERIFICATION stamp must not be written without a
    // known check time.
    expect(client.updates.some((u) => 'data_freshness' in u.patch)).toBe(true);
    expect(
      client.updates.some((u) => u.patch.price_verification_status === 'verified')
    ).toBe(false);
  });

  it('a 42703 (migration 045 unapplied) never fails the product — the stamp is skipped', async () => {
    const client = pipelineFakeClient({ failVerificationUpdate: true });
    const r = await refreshPricesViaPipeline(client as never);
    expect(r.refreshed).toBe(1);
    expect(r.failed).toBe(0);
    expect(client.updates.some((u) => 'data_freshness' in u.patch)).toBe(true);
  });

  it('a processor that refreshes nothing stamps nothing', async () => {
    mocks.processor.mockResolvedValue({ success: true, processed: 0 });
    const client = pipelineFakeClient();
    const r = await refreshPricesViaPipeline(client as never);
    expect(r.refreshed).toBe(0);
    expect(r.failed).toBe(1);
    expect(client.updates).toHaveLength(0);
  });

  it('a partial failure refreshes the good product and counts the bad one, never aborting the batch (T8)', async () => {
    // Phase 4 (test quality, G/T8): no partial-failure refresh
    // test existed — a single failing product could silently
    // abort the whole run, or silently count as refreshed. The
    // loop is per-product try/catch: p-1 refreshes + stamps, p-2
    // throws, the batch reports checked 2 / refreshed 1 /
    // failed 1 with the error named, and p-2 gets no stamp.
    mocks.processor.mockImplementation((job: { data?: { productId?: string } }) =>
      job.data?.productId === 'p-1'
        ? Promise.resolve({ success: true, processed: 1, fetchedAt: FETCHED_AT })
        : Promise.reject(new Error('provider boom'))
    );
    const client = pipelineFakeClient({ secondProduct: true });
    const r = await refreshPricesViaPipeline(client as never);
    expect(r.available).toBe(true);
    expect(r.checked).toBe(2);
    expect(r.refreshed).toBe(1);
    expect(r.failed).toBe(1);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain('p-2');
    expect(r.errors[0]).toContain('provider boom');
    const p1Stamp = client.updates.find(
      (u) => u.table === 'products' && u.patch.price_verification_status === 'verified'
    );
    expect(p1Stamp).toBeDefined();
    expect(client.updates.filter((u) => u.table === 'products')).toHaveLength(2);
  });
});
