/**
 * N-H-01 — Stripe subscription-sync upsert (FIX 1, 30 Nov 2026).
 *
 * BUG (verified in code, Brief 1): syncSubscriptionFromStripe called
 * `supabase.from('subscriptions').upsert({...})` with no `onConflict`
 * and no error check. The payload carries no `id`, so PostgREST
 * defaulted the conflict target to the PK; every repeat event for an
 * existing user attempted a fresh insert, hit the `user_id` UNIQUE
 * violation (migration 009:158), and the catch swallowed it — the
 * local row kept its stale status / period while the event was
 * recorded as processed. FIX: `onConflict: 'user_id'`, check the
 * returned `{ error }`, log loudly, and throw so processWebhookEvent
 * marks the event 'failed' and the route answers 500 for a Stripe
 * retry (same pattern as the webhook_events insert).
 *
 * These tests drive processWebhookEvent exactly as the route does
 * (data IS the Stripe object) plus direct calls to
 * syncSubscriptionFromStripe, against a fake Supabase client that
 * simulates a real upsert keyed by user_id. Stubbed Stripe client +
 * fabricated events; never a live call. Stripe stays in TEST mode.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnySupabaseClient } from '@/lib/supabase/types';
import { processWebhookEvent, syncSubscriptionFromStripe } from '@/services/stripe';

type SubRow = Record<string, unknown>;

function defaultStripeSub(): Record<string, unknown> {
  return {
    id: 'sub_123',
    customer: 'cus_123',
    status: 'active',
    metadata: { userId: 'user-1', plan: 'premium' },
    current_period_start: 1762900000,
    current_period_end: 1765500000,
    canceled_at: null,
    ended_at: null,
    trial_start: null,
    trial_end: null,
    cancel_at_period_end: false,
    items: { data: [{ price: { id: 'price_test' }, quantity: 1 }] },
  };
}

// Mutable Stripe subscription: tests change its status / period
// between deliveries to simulate a renewal or plan change.
const stripeStub = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
}));

vi.mock('@/lib/stripe', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/lib/stripe')>();
  return {
    ...orig,
    getStripe: () => ({
      subscriptions: {
        retrieve: async () => stripeStub.current,
      },
    }),
    isStripeConfigured: () => true,
  };
});

const emailMocks = vi.hoisted(() => ({
  sendSubscriptionEmail: vi.fn(async () => ({ success: true })),
  sendInvoiceEmail: vi.fn(async () => ({ success: true })),
}));

vi.mock('@/services/email', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/services/email')>();
  return {
    ...orig,
    sendSubscriptionEmail: emailMocks.sendSubscriptionEmail,
    sendInvoiceEmail: emailMocks.sendInvoiceEmail,
  };
});

/**
 * Fake Supabase client. The subscriptions upsert behaves like the
 * real one with onConflict 'user_id': the row is keyed by user_id,
 * so a repeat upsert for the same user UPDATES the single row
 * instead of adding a second one. `nextUpsertError` lets a test
 * inject a DB error (e.g. a 23505 UNIQUE violation) for the next
 * upsert call only.
 */
function makeFakeClient() {
  const subsByUserId = new Map<string, SubRow>();
  const upsertCalls: Array<{
    row: Record<string, unknown>;
    options?: Record<string, unknown>;
  }> = [];
  const webhookInserts: Array<Record<string, unknown>> = [];
  const outcomeUpdates: Array<Record<string, unknown>> = [];
  const client = {
    subsByUserId,
    upsertCalls,
    webhookInserts,
    outcomeUpdates,
    nextUpsertError: null as { message: string; code: string } | null,
    from(table: string) {
      if (table === 'webhook_events') {
        return {
          select() {
            return {
              eq() {
                return {
                  async maybeSingle() {
                    return { data: null, error: null };
                  },
                };
              },
            };
          },
          async insert(row: Record<string, unknown>) {
            webhookInserts.push(row);
            return { error: null };
          },
          update(values: Record<string, unknown>) {
            return {
              eq: async (_col: string, value: string) => {
                outcomeUpdates.push({ ...values, _eq: value });
                return { error: null };
              },
            };
          },
        };
      }
      if (table === 'subscriptions') {
        return {
          select() {
            return {
              eq(_col: string, value: string) {
                return {
                  async maybeSingle() {
                    return { data: subsByUserId.get(value) ?? null, error: null };
                  },
                };
              },
            };
          },
          update(values: Record<string, unknown>) {
            return {
              eq: async (_col: string, value: string) => {
                const row = subsByUserId.get(value);
                if (row) subsByUserId.set(value, { ...row, ...values });
                return { error: null };
              },
            };
          },
          async upsert(
            row: Record<string, unknown>,
            options?: Record<string, unknown>
          ) {
            upsertCalls.push({ row, options });
            if (client.nextUpsertError) {
              const error = client.nextUpsertError;
              client.nextUpsertError = null;
              return { error };
            }
            subsByUserId.set(row.user_id as string, { ...row });
            return { error: null };
          },
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
  return client;
}

/** Exactly what the route passes: data IS the Stripe object. */
function asRouteShape(id: string, type: string, object: Record<string, unknown>) {
  return { id, type, data: { ...object } };
}

describe('N-H-01: repeat subscription events update the row instead of duplicating it', () => {
  beforeEach(() => {
    stripeStub.current = defaultStripeSub();
  });

  it('two customer.subscription.updated deliveries for the same user leave exactly one row, with the latest values', async () => {
    const client = makeFakeClient();

    // First delivery: active, period ending 1765500000.
    await processWebhookEvent(
      client as unknown as AnySupabaseClient,
      asRouteShape('evt_sub_upd_1', 'customer.subscription.updated', {
        id: 'sub_123',
        object: 'subscription',
        customer: 'cus_123',
        status: 'active',
      })
    );

    // Second delivery (new event id, e.g. a renewal): same user,
    // new status and a later period end.
    stripeStub.current = {
      ...defaultStripeSub(),
      status: 'past_due',
      current_period_end: 1768100000,
    };
    await processWebhookEvent(
      client as unknown as AnySupabaseClient,
      asRouteShape('evt_sub_upd_2', 'customer.subscription.updated', {
        id: 'sub_123',
        object: 'subscription',
        customer: 'cus_123',
        status: 'past_due',
      })
    );

    // Both deliveries ran the sync, each targeting user_id.
    expect(client.upsertCalls).toHaveLength(2);
    for (const call of client.upsertCalls) {
      expect(call.options).toMatchObject({ onConflict: 'user_id' });
      expect(call.row).toMatchObject({
        user_id: 'user-1',
        stripe_subscription_id: 'sub_123',
      });
    }
    // One row per user — updated, not duplicated — with the latest values.
    expect(client.subsByUserId.size).toBe(1);
    expect(client.subsByUserId.get('user-1')).toMatchObject({
      user_id: 'user-1',
      status: 'past_due',
      current_period_end: new Date(1768100000 * 1000).toISOString(),
    });
    // Both events recorded as processed.
    expect(client.outcomeUpdates).toHaveLength(2);
    expect(client.outcomeUpdates[1]).toMatchObject({
      status: 'processed',
      _eq: 'evt_sub_upd_2',
    });
  });

  it('syncSubscriptionFromStripe passes onConflict user_id on a direct call', async () => {
    const client = makeFakeClient();
    await syncSubscriptionFromStripe(
      client as unknown as AnySupabaseClient,
      'sub_123'
    );
    expect(client.upsertCalls).toHaveLength(1);
    expect(client.upsertCalls[0].options).toMatchObject({
      onConflict: 'user_id',
    });
    expect(client.subsByUserId.get('user-1')).toMatchObject({
      user_id: 'user-1',
      plan: 'premium',
      status: 'active',
    });
  });
});

describe('N-H-01: a UNIQUE-violation upsert error surfaces instead of being swallowed', () => {
  beforeEach(() => {
    stripeStub.current = defaultStripeSub();
  });

  it('syncSubscriptionFromStripe throws on a 23505 upsert error', async () => {
    const client = makeFakeClient();
    client.nextUpsertError = {
      message:
        'duplicate key value violates unique constraint "subscriptions_user_id_key"',
      code: '23505',
    };
    await expect(
      syncSubscriptionFromStripe(client as unknown as AnySupabaseClient, 'sub_123')
    ).rejects.toThrow('Failed to sync subscription sub_123 for user user-1');
    // Nothing was written for the failed sync.
    expect(client.subsByUserId.size).toBe(0);
  });

  it('processWebhookEvent marks the event failed and rethrows, so the route answers 500 and Stripe retries', async () => {
    const client = makeFakeClient();
    client.nextUpsertError = {
      message:
        'duplicate key value violates unique constraint "subscriptions_user_id_key"',
      code: '23505',
    };
    await expect(
      processWebhookEvent(
        client as unknown as AnySupabaseClient,
        asRouteShape('evt_sub_upd_3', 'customer.subscription.updated', {
          id: 'sub_123',
          object: 'subscription',
          customer: 'cus_123',
          status: 'active',
        })
      )
    ).rejects.toThrow('Failed to sync subscription sub_123 for user user-1');
    // The event was recorded, then stamped 'failed' (not 'processed')
    // — a Stripe retry reprocesses it instead of skipping it.
    expect(client.webhookInserts).toHaveLength(1);
    expect(client.outcomeUpdates).toHaveLength(1);
    expect(client.outcomeUpdates[0]).toMatchObject({
      status: 'failed',
      _eq: 'evt_sub_upd_3',
    });
    expect(client.outcomeUpdates[0].error).toMatch(
      /Failed to sync subscription sub_123/
    );
  });
});
