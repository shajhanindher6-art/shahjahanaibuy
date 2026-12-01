/**
 * M-30 gate (Cycle 2, 2026-11-23) — schema validation on public
 * mutating routes.
 *
 * The public slice is COMPLETE: every public unauthenticated
 * mutating route with a JSON body calls validateBody (wired in
 * Cycle 2; the admin slice was already complete). This file is the
 * ratchet that keeps it complete:
 *
 * 1. Static scan: every mutating route file under app/api is
 *    classified — validated (calls validateBody), authed backlog
 *    (requireAuth / requireAdmin / requirePermission /
 *    requireVerifiedEmail / session getUser), or exempt (listed
 *    below with its marker). A public route that is neither
 *    validated nor exempt FAILS the gate, so a new public mutating
 *    route cannot land without a schema. (requireVerifiedEmail,
 *    added by the instant-signup task for sensitive routes, is
 *    requireAuth PLUS a verified-email check — it counts as
 *    authed, and strictly stronger.)
 * 2. Ratchets: the validated count must not drop below 37 and the
 *    authed backlog must not grow above 66. (Counts measured
 *    2026-11-23 over 108 mutating route files; re-counted
 *    2026-11-25 over 109 files — the +1 is the new POST
 *    /api/v1/auth/resend, added by the auth audit with a
 *    validateBody schema, so the validated count rose by one and
 *    the backlog is unchanged. Re-counted 2026-11-26 over 110
 *    files — the +1 is the new POST /api/v1/auth/recovery/complete,
 *    added by Task 8 (F1/M-12) with a validateBody schema, so the
 *    validated count rose by one (38 → 39) and the backlog is
 *    unchanged at 66. Re-count before repeating the numbers.)
 * 3. Behaviour: bad input to each of the 10 Cycle 2 routes returns
 *    400 (or, for the fail-open geo-click beacon, 200 with
 *    tracked:false) with the generic error envelope — and the
 *    routes' own error messages are preserved where the schema
 *    leaves required-ness to the route.
 *
 * EXEMPT by design (raw body or no body — there is no JSON body
 * for validateBody to check):
 * - alerts/check, notifications/digest, notifications/process:
 *   cron POSTs with NO body; CRON_SECRET is the gate.
 * - webhooks/stripe: Stripe signature-verified raw body; the
 *   Stripe SDK constructs the event, so a Zod schema over the
 *   parsed body would add nothing.
 * - tools/smart-home/webhook: HMAC-verified raw body
 *   (verifySmartHomeWebhookSignature); same reasoning.
 *
 * NOT exempt: settings/webhooks POST is session-authenticated
 * (supabase.auth.getUser → 401), so it counts in the authed
 * backlog, not the public slice. POST /api/v1/referrals/attribute
 * stays unwired on purpose (it soft-ignores an invalid code by
 * contract) and counts in the backlog too.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';

// ---------- Static gate ----------

const MUTATING = ['POST', 'PUT', 'PATCH', 'DELETE'];

interface RouteFileInfo {
  file: string;
  src: string;
  mutating: boolean;
  validated: boolean;
  authed: boolean;
}

function listRouteFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) listRouteFiles(p, out);
    else if (entry === 'route.ts') out.push(p);
  }
  return out;
}

function scanRouteFiles(): RouteFileInfo[] {
  const root = join(process.cwd(), 'app/api');
  return listRouteFiles(root).map((file) => {
    const src = readFileSync(file, 'utf8');
    const mutating = MUTATING.some((m) =>
      new RegExp(`export\\s+async\\s+function\\s+${m}\\b`).test(src)
    );
    return {
      file: file.slice(root.length + 1),
      src,
      mutating,
      validated: src.includes('validateBody('),
      authed:
        /requireAuth|requireAdmin|requirePermission|requireVerifiedEmail/.test(src) ||
        src.includes('auth.getUser'),
    };
  });
}

/** Exempt public routes: path (relative to app/api) → marker that must still be present. */
const EXEMPT: Record<string, { marker: string; reason: string }> = {
  'v1/alerts/check/route.ts': {
    marker: 'CRON_SECRET',
    reason: 'cron POST with no body',
  },
  'v1/notifications/digest/route.ts': {
    marker: 'CRON_SECRET',
    reason: 'cron POST with no body',
  },
  'v1/notifications/process/route.ts': {
    marker: 'CRON_SECRET',
    reason: 'cron POST with no body',
  },
  'webhooks/stripe/route.ts': {
    marker: 'constructEvent',
    reason: 'Stripe signature-verified raw body',
  },
  'v1/tools/smart-home/webhook/route.ts': {
    marker: 'verifySmartHomeWebhookSignature',
    reason: 'HMAC-verified raw body',
  },
};

/** Public routes wired in the Cycle 2 slice (must stay wired). */
const PUBLIC_WIRED = [
  'v1/affiliate/geo-click/route.ts',
  'v1/affiliate/transform/route.ts',
  'v1/alerts/guest/route.ts',
  'v1/alerts/guest/unsubscribe/route.ts',
  'v1/comparison/route.ts',
  'v1/deal-finder/route.ts',
  'v1/gifts/route.ts',
  'v1/scan/route.ts',
  'v1/tools/ai-qa/route.ts',
  'v1/visual-search/route.ts',
];

describe('M-30 gate — public mutating routes are schema-validated', () => {
  it('every public mutating route is validated or explicitly exempt', () => {
    const files = scanRouteFiles().filter((f) => f.mutating);
    const publicUnvalidated: string[] = [];
    for (const f of files) {
      if (f.validated || f.authed) continue;
      if (EXEMPT[f.file]) continue;
      publicUnvalidated.push(f.file);
    }
    expect(publicUnvalidated).toEqual([]);
  });

  it('every Cycle 2 public route still calls validateBody with its schema', () => {
    const byFile = new Map(
      scanRouteFiles().map((f) => [f.file, f] as const)
    );
    const schemas: Record<string, string> = {
      'v1/affiliate/geo-click/route.ts': 'affiliateGeoClickSchema',
      'v1/affiliate/transform/route.ts': 'affiliateTransformSchema',
      'v1/alerts/guest/route.ts': 'guestAlertSchema',
      'v1/alerts/guest/unsubscribe/route.ts': 'tokenBodySchema',
      'v1/comparison/route.ts': 'comparisonSchema',
      'v1/deal-finder/route.ts': 'dealFinderSchema',
      'v1/gifts/route.ts': 'giftsSchema',
      'v1/scan/route.ts': 'scanSchema',
      'v1/tools/ai-qa/route.ts': 'aiQaSchema',
      'v1/visual-search/route.ts': 'visualSearchSchema',
    };
    for (const file of PUBLIC_WIRED) {
      const info = byFile.get(file);
      expect(info, `${file} exists`).toBeDefined();
      expect(info!.validated, `${file} calls validateBody`).toBe(true);
      expect(info!.src).toContain(schemas[file]);
    }
  });

  it('every exempt route still carries its exemption marker', () => {
    const byFile = new Map(
      scanRouteFiles().map((f) => [f.file, f] as const)
    );
    for (const [file, { marker, reason }] of Object.entries(EXEMPT)) {
      const info = byFile.get(file);
      expect(info, `${file} exists`).toBeDefined();
      expect(info!.src).toContain(marker);
      expect(reason.length).toBeGreaterThan(0);
    }
  });

  it('ratchet: validated count does not drop below 37, authed backlog does not grow above 66', () => {
    const files = scanRouteFiles().filter((f) => f.mutating);
    const validated = files.filter((f) => f.validated).length;
    const backlog = files.filter(
      (f) => !f.validated && (f.authed || !EXEMPT[f.file])
    ).length;
    expect(files.length).toBe(110);
    expect(validated).toBeGreaterThanOrEqual(37);
    expect(backlog).toBeLessThanOrEqual(66);
  });
});

// ---------- Behaviour ----------

const fakeService = vi.hoisted(() => ({ client: null as unknown }));

vi.mock('@/lib/supabase/service', () => ({
  createSupabaseServiceClient: () => fakeService.client,
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => ({
    auth: { getUser: async () => ({ data: { user: null }, error: null }) },
    from: () => ({
      select: () => ({
        eq: () => ({ is: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
      }),
    }),
  }),
}));

import { POST as geoClickPOST } from '@/app/api/v1/affiliate/geo-click/route';
import { POST as transformPOST } from '@/app/api/v1/affiliate/transform/route';
import { POST as guestAlertPOST } from '@/app/api/v1/alerts/guest/route';
import { POST as guestUnsubPOST } from '@/app/api/v1/alerts/guest/unsubscribe/route';
import { POST as comparisonPOST } from '@/app/api/v1/comparison/route';
import { POST as dealFinderPOST } from '@/app/api/v1/deal-finder/route';
import { POST as giftsPOST } from '@/app/api/v1/gifts/route';
import { POST as scanPOST } from '@/app/api/v1/scan/route';
import { POST as aiQaPOST } from '@/app/api/v1/tools/ai-qa/route';

let ipCounter = 0;
function req(path: string, body: unknown, rawBody?: string) {
  ipCounter += 1;
  return new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-real-ip': `203.0.113.${ipCounter}`,
    },
    body: rawBody ?? JSON.stringify(body),
  });
}

type ErrorBody = {
  success: boolean;
  error: { code: string; message: string };
};

async function errorBody(res: Response): Promise<ErrorBody> {
  return (await res.json()) as ErrorBody;
}

function expectGeneric400(body: ErrorBody) {
  expect(body.success).toBe(false);
  expect(body.error.code).toBe('BAD_REQUEST');
  expect(body.error.message).not.toMatch(/column|table|SELECT|Error:|at\s+\w+\s+\(/);
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/v1/affiliate/geo-click — beacon never 400s (M-30)', () => {
  it('a non-string targetUrl returns 200 with tracked:false', async () => {
    const res = await geoClickPOST(
      req('/api/v1/affiliate/geo-click', { targetUrl: 123 })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { tracked: boolean } };
    expect(body.success).toBe(true);
    expect(body.data.tracked).toBe(false);
  });

  it('a non-object body returns 200 with tracked:false', async () => {
    const res = await geoClickPOST(
      req('/api/v1/affiliate/geo-click', [1, 2, 3])
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { tracked: boolean } };
    expect(body.data.tracked).toBe(false);
  });
});

describe('POST /api/v1/affiliate/transform — bad input → 400 (M-30)', () => {
  it('a non-string entry now 400s (was 200 with a null entry)', async () => {
    const res = await transformPOST(
      req('/api/v1/affiliate/transform', {
        urls: ['https://www.amazon.com/s?k=x', 123],
      })
    );
    expect(res.status).toBe(400);
    expectGeneric400(await errorBody(res));
  });

  it('an empty urls array keeps the route message', async () => {
    const res = await transformPOST(
      req('/api/v1/affiliate/transform', { urls: [] })
    );
    expect(res.status).toBe(400);
    const body = await errorBody(res);
    expect(body.error.message).toBe(
      'urls must be a non-empty array of at most 20 URLs'
    );
  });

  it('a valid string array still transforms (passthrough with no tag configured)', async () => {
    const res = await transformPOST(
      req('/api/v1/affiliate/transform', {
        urls: ['https://www.amazon.com/s?k=macbook'],
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { urls: unknown[] } };
    expect(body.success).toBe(true);
    expect(body.data.urls).toEqual(['https://www.amazon.com/s?k=macbook']);
  });
});

describe('POST /api/v1/alerts/guest — bad input → 400 (M-30)', () => {
  it('a non-string email 400s from the schema', async () => {
    const res = await guestAlertPOST(
      req('/api/v1/alerts/guest', {
        email: 123,
        productId: 'p1',
        alertType: 'deal',
      })
    );
    expect(res.status).toBe(400);
    expectGeneric400(await errorBody(res));
  });

  it('an unknown alertType keeps the route message', async () => {
    const res = await guestAlertPOST(
      req('/api/v1/alerts/guest', {
        email: 'a@b.com',
        productId: 'p1',
        alertType: 'bogus',
      })
    );
    expect(res.status).toBe(400);
    const body = await errorBody(res);
    expect(body.error.message).toBe(
      'alertType must be one of: price_drop, back_in_stock, deal'
    );
  });

  it('a JSON null targetPrice is accepted by the schema (route stores null for non-price_drop)', async () => {
    // Reaches the product lookup, not a schema 400: the schema must
    // not reject the null the route legitimately stores.
    const res = await guestAlertPOST(
      req('/api/v1/alerts/guest', {
        email: 'a@b.com',
        productId: 'p1',
        alertType: 'deal',
        targetPrice: null,
      })
    );
    // The mocked server client finds no product → route's own 400.
    expect(res.status).toBe(400);
    const body = await errorBody(res);
    expect(body.error.message).toBe('Unknown product');
  });
});

describe('POST /api/v1/alerts/guest/unsubscribe — bad input → 400 (M-30)', () => {
  it('a non-string token 400s from the schema', async () => {
    const res = await guestUnsubPOST(
      req('/api/v1/alerts/guest/unsubscribe', { token: 123 })
    );
    expect(res.status).toBe(400);
    expectGeneric400(await errorBody(res));
  });

  it('a missing token keeps the route message', async () => {
    const res = await guestUnsubPOST(
      req('/api/v1/alerts/guest/unsubscribe', {})
    );
    expect(res.status).toBe(400);
    const body = await errorBody(res);
    expect(body.error.message).toBe('An unsubscribe token is required');
  });
});

describe('POST /api/v1/comparison — bad input → 400 (M-30)', () => {
  it('malformed JSON now 400s (was a 500 from the bare request.json())', async () => {
    const res = await comparisonPOST(
      req('/api/v1/comparison', null, '{not json')
    );
    expect(res.status).toBe(400);
    expectGeneric400(await errorBody(res));
  });

  it('one productId keeps the route message', async () => {
    const res = await comparisonPOST(
      req('/api/v1/comparison', { productIds: ['only-one'] })
    );
    expect(res.status).toBe(400);
    const body = await errorBody(res);
    expect(body.error.message).toBe(
      'productIds must be an array of 2 to 5 product IDs'
    );
  });

  it('a non-string entry 400s', async () => {
    const res = await comparisonPOST(
      req('/api/v1/comparison', { productIds: ['a', 123] })
    );
    expect(res.status).toBe(400);
    expectGeneric400(await errorBody(res));
  });
});

describe('POST /api/v1/deal-finder — bad input → 400 (M-30)', () => {
  it('a message over 500 chars 400s from the schema', async () => {
    const res = await dealFinderPOST(
      req('/api/v1/deal-finder', { message: 'x'.repeat(600) })
    );
    expect(res.status).toBe(400);
    expectGeneric400(await errorBody(res));
  });

  it('a non-string country 400s from the schema', async () => {
    const res = await dealFinderPOST(
      req('/api/v1/deal-finder', { message: 'cheap laptop', country: 123 })
    );
    expect(res.status).toBe(400);
    expectGeneric400(await errorBody(res));
  });
});

describe('POST /api/v1/gifts — bad input → 400 (M-30)', () => {
  it('a non-string interests entry 400s from the schema', async () => {
    const res = await giftsPOST(
      req('/api/v1/gifts', { occasion: 'birthday', interests: ['tech', 123] })
    );
    expect(res.status).toBe(400);
    expectGeneric400(await errorBody(res));
  });
});

describe('POST /api/v1/scan — bad input → 400 (M-30)', () => {
  it('non-string keywords 400 from the schema', async () => {
    const res = await scanPOST(req('/api/v1/scan', { keywords: 123 }));
    expect(res.status).toBe(400);
    expectGeneric400(await errorBody(res));
  });

  it('empty keywords keep the route message', async () => {
    const res = await scanPOST(req('/api/v1/scan', { keywords: '' }));
    expect(res.status).toBe(400);
    const body = await errorBody(res);
    expect(body.error.message).toContain('Enter the product name or keywords');
  });
});

describe('POST /api/v1/tools/ai-qa — bad input → 400 (M-30)', () => {
  it('a non-string slug 400s from the schema', async () => {
    const res = await aiQaPOST(
      req('/api/v1/tools/ai-qa', { slug: 123, question: 'Is this good?' })
    );
    expect(res.status).toBe(400);
    expectGeneric400(await errorBody(res));
  });

  it('a sub-3-char question keeps the route message', async () => {
    const res = await aiQaPOST(
      req('/api/v1/tools/ai-qa', { slug: 'macbook-air-13', question: 'hi' })
    );
    expect(res.status).toBe(400);
    const body = await errorBody(res);
    expect(body.error.message).toBe(
      'Please ask a question of at least 3 characters.'
    );
  });
});
