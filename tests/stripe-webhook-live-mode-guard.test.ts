/**
 * Stripe webhook live-mode guard tests (N-L-02, S2#11).
 *
 * GAP: checkout and portal refuse a live secret key without the
 * owner's deliberate launch approval (`STRIPE_LIVE_LAUNCHED=true`)
 * with 503 + a loud log, but the webhook route had no such check.
 * With a live key + live webhook secret set accidentally,
 * `processWebhookEvent` would have called
 * `syncSubscriptionFromStripe` (live `stripe.subscriptions.retrieve`)
 * and granted paid plans while checkout refused live sessions.
 *
 * These tests hit the REAL route handler with a REAL Stripe SDK
 * instance (offline HMAC verification only — no network, no live
 * keys): the signing secret is an obvious test-only fake
 * (`whsec_test_...`), the Stripe secret key is a fake test key, the
 * webhook handler (`processWebhookEvent`) and the Supabase service
 * client are mocked at the boundary. The mocked
 * `isStripeLiveModeBlocked` is flipped per test via a hoisted
 * mutable flag — the route's guard call itself is what is proven,
 * not the `lib/stripe.ts` primitive (already covered by
 * `tests/stripe-live-guard.test.ts`).
 *
 * A live-mode-blocked request must be refused with 503 BEFORE
 * signature verification runs: even a garbage or missing signature
 * gets 503 (not 400), and `processWebhookEvent` never runs. In
 * test mode (not blocked) a valid signature still reaches the
 * handler (200).
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import Stripe from 'stripe';
import { NextRequest } from 'next/server';

// Obvious test-only fake secrets — never real keys, never live.
// Held in vi.hoisted so the vi.mock factories below (which are
// hoisted above this line) may reference them.
const { TEST_WEBHOOK_SECRET, TEST_STRIPE_KEY } = vi.hoisted(() => ({
  TEST_WEBHOOK_SECRET: 'whsec_test_fake_secret_for_live_guard_tests_only',
  TEST_STRIPE_KEY: 'sk_test_fake_key_for_live_guard_tests_only',
}));

const mocks = vi.hoisted(() => ({
  processWebhookEvent: vi.fn(async () => undefined),
}));

// Mutable per-test switch for the mocked live-mode guard.
const guardState = vi.hoisted(() => ({ blocked: false }));

// The route reads the webhook secret from the env layer, which is
// evaluated at import time — mock the layer so the route sees the
// test-only fake secret without touching process.env for real.
vi.mock('@/lib/config/env', () => ({
  env: { stripeWebhookSecret: TEST_WEBHOOK_SECRET },
}));

// Real Stripe SDK instance (constructed with a fake test key):
// `webhooks.constructEvent` / `generateTestHeaderString` are pure
// offline HMAC operations, so signature verification is genuinely
// exercised — not stubbed out. Only the live-mode guard is stubbed,
// via the per-test flag above.
vi.mock('@/lib/stripe', async () => {
  const { default: StripeSdk } = await import('stripe');
  const stripe = new StripeSdk(TEST_STRIPE_KEY, {
    apiVersion: '2023-10-16',
    typescript: true,
  });
  return {
    getStripe: () => stripe,
    isStripeConfigured: () => true,
    isStripeLiveMode: () => guardState.blocked,
    isStripeLiveLaunchApproved: () => false,
    isStripeLiveModeBlocked: () => guardState.blocked,
  };
});

vi.mock('@/services/stripe', () => ({
  processWebhookEvent: mocks.processWebhookEvent,
}));

vi.mock('@/lib/supabase/service', () => ({
  // The handler is mocked, so the client is never used — it only
  // has to exist so the route does not take its 503 branch.
  createSupabaseServiceClient: () => ({}),
}));

// Imported after the mocks so the route uses the fakes above.
import { POST } from '@/app/api/webhooks/stripe/route';

// A second real-SDK instance, used ONLY to sign test payloads.
const signingStripe = new Stripe(TEST_STRIPE_KEY, {
  apiVersion: '2023-10-16',
  typescript: true,
});

const EVENT_PAYLOAD = JSON.stringify({
  id: 'evt_test_live_guard_1',
  type: 'checkout.session.completed',
  data: {
    object: {
      id: 'cs_test_live_guard_1',
      object: 'checkout.session',
      customer: 'cus_test_1',
      subscription: 'sub_test_1',
    },
  },
});

let ipCounter = 0;
function webhookRequest(payload: string, signature: string | null) {
  ipCounter += 1;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    // Unique IP per request so the route's 30/min/IP bucket can
    // never interfere with the guard assertions.
    'x-real-ip': `203.0.113.${100 + ipCounter}`,
  };
  if (signature !== null) headers['stripe-signature'] = signature;
  return new NextRequest('http://localhost/api/webhooks/stripe', {
    method: 'POST',
    headers,
    body: payload,
  });
}

function sign(payload: string, secret: string = TEST_WEBHOOK_SECRET): string {
  return signingStripe.webhooks.generateTestHeaderString({
    payload,
    secret,
  });
}

describe('POST /api/webhooks/stripe — live-mode guard (N-L-02)', () => {
  beforeEach(() => {
    mocks.processWebhookEvent.mockClear();
    guardState.blocked = false;
  });

  it('live-mode blocked + valid signature → 503 and the handler never runs', async () => {
    guardState.blocked = true;
    const res = await POST(webhookRequest(EVENT_PAYLOAD, sign(EVENT_PAYLOAD)));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(body.error.message).toMatch(/not launched yet/i);
    expect(mocks.processWebhookEvent).not.toHaveBeenCalled();
  });

  it('live-mode blocked + garbage signature → 503 (not 400): guard runs before signature verification', async () => {
    guardState.blocked = true;
    const res = await POST(webhookRequest(EVENT_PAYLOAD, 't=123,v=not-a-real-signature'));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.message).toMatch(/not launched yet/i);
    expect(mocks.processWebhookEvent).not.toHaveBeenCalled();
  });

  it('live-mode blocked + missing signature header → 503 (not 400): guard runs before the signature check', async () => {
    guardState.blocked = true;
    const res = await POST(webhookRequest(EVENT_PAYLOAD, null));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.message).toMatch(/not launched yet/i);
    expect(mocks.processWebhookEvent).not.toHaveBeenCalled();
  });

  it('not blocked (test mode) + valid signature → 200 and the handler runs (no regression)', async () => {
    guardState.blocked = false;
    const res = await POST(webhookRequest(EVENT_PAYLOAD, sign(EVENT_PAYLOAD)));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true, data: { received: true } });
    expect(mocks.processWebhookEvent).toHaveBeenCalledTimes(1);
  });
});
