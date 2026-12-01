/**
 * Overnight B3 (H-3) — POST /api/v1/affiliate/click runs on the
 * service-role client (same pattern as geo-click), never the
 * session client: the session client's INSERT policy allows
 * authenticated users only, so it could not track logged-out
 * clicks. The handler is run for real with only the service
 * client mocked — same pattern as the geo-click beacon tests in
 * tests/m30-public-validation-gate.test.ts.
 *
 * Pinned here:
 * - a valid click is inserted through the service client and the
 *   `increment_affiliate_clicks` RPC is still called with the
 *   link id (the RPC itself is untouched — see the UNRESOLVED
 *   note in the route: no definition exists in the repo);
 * - a missing service client fails loud (500), never silently
 *   falls back to the anon/session client;
 * - an insert error still 500s with the existing message.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';
import { POST } from '@/app/api/v1/affiliate/click/route';

const clickState = vi.hoisted(() => ({
  serviceAvailable: true,
  inserts: [] as Array<Record<string, unknown>>,
  rpcCalls: [] as Array<{ name: string; args: unknown }>,
  insertError: null as { message: string } | null,
}));

vi.mock('@/lib/supabase/service', () => ({
  createSupabaseServiceClient: () => {
    if (!clickState.serviceAvailable) return null;
    return {
      from: (table: string) => ({
        insert: async (row: Record<string, unknown>) => {
          if (table === 'affiliate_clicks') clickState.inserts.push(row);
          return { error: clickState.insertError };
        },
      }),
      rpc: async (name: string, args: unknown) => {
        clickState.rpcCalls.push({ name, args });
        return { data: null, error: null };
      },
    };
  },
}));

let ipCounter = 0;
function clickRequest(body: unknown) {
  ipCounter += 1;
  return new NextRequest('http://localhost/api/v1/affiliate/click', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-real-ip': `203.0.113.${ipCounter}`,
    },
    body: JSON.stringify(body),
  });
}

const VALID_BODY = {
  affiliateLinkId: 'link-1',
  productId: 'prod-1',
  retailerName: 'Amazon',
  clickedPrice: 999,
};

beforeEach(() => {
  clickState.serviceAvailable = true;
  clickState.inserts = [];
  clickState.rpcCalls = [];
  clickState.insertError = null;
});

describe('POST /api/v1/affiliate/click — service client (B3 H-3)', () => {
  it('inserts the click through the service client and still calls the counter RPC', async () => {
    const res = await POST(clickRequest(VALID_BODY));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { tracked: boolean } };
    expect(body.success).toBe(true);
    expect(body.data.tracked).toBe(true);
    expect(clickState.inserts).toHaveLength(1);
    expect(clickState.inserts[0]).toEqual({
      affiliate_link_id: 'link-1',
      product_id: 'prod-1',
      retailer_name: 'Amazon',
      clicked_price: 999,
    });
    expect(clickState.rpcCalls).toEqual([
      { name: 'increment_affiliate_clicks', args: { link_id: 'link-1' } },
    ]);
  });

  it('fails loud (500) when the service client is unavailable — never anon fallback', async () => {
    clickState.serviceAvailable = false;
    const res = await POST(clickRequest(VALID_BODY));
    expect(res.status).toBe(500);
    const body = (await res.json()) as {
      success: boolean;
      error: { message: string };
    };
    expect(body.success).toBe(false);
    expect(body.error.message).toContain('service client not configured');
    expect(clickState.inserts).toHaveLength(0);
    expect(clickState.rpcCalls).toHaveLength(0);
  });

  it('an insert error still 500s with the existing message', async () => {
    clickState.insertError = { message: 'relation does not exist' };
    const res = await POST(clickRequest(VALID_BODY));
    expect(res.status).toBe(500);
    const body = (await res.json()) as {
      success: boolean;
      error: { message: string };
    };
    expect(body.error.message).toBe('Failed to track affiliate click');
  });

  it('the route uses the service client, not the session client', () => {
    const src = readFileSync(
      `${process.cwd()}/app/api/v1/affiliate/click/route.ts`,
      'utf8'
    );
    expect(src).toContain('createSupabaseServiceClient');
    expect(src).not.toContain('createSupabaseServerClient');
  });
});
