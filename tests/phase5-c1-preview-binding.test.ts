/**
 * Phase 5, WS1 (C1) — preview → approve binding tests.
 *
 * The binding is the server-issued, HMAC-signed preview token:
 * it signs the EXACT reviewed rows, the check time and the source.
 * Approve verifies it before any row may become verified. Each
 * test below asserts the decision is NOT eligible AND no trusted
 * check time survives (checkedAt null) — i.e. no verified stamp
 * can be conferred from the tampered input. Route-level proof
 * (400 / unverified inserts / verified-on-gate-pass) lives in
 * tests/phase5-c1-intake-approve-route.test.ts.
 *
 * No DB, no network: the secret is a test-only value set on
 * process.env for these tests and removed afterwards.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  issuePreviewToken,
  verifyPreviewToken,
  resolveBoundIntakeVerification,
  createMemoryPreviewConsumptionStore,
  isPreviewTokenConsumedInAuditLog,
  canonicalPreviewRowsHash,
  PREVIEW_TOKEN_TTL_MS,
  PREVIEW_SIGNING_SECRET_ENV,
} from '@/services/intake-preview-binding';
import { priceVerificationForIntakeSource } from '@/services/price-verification';
import type { IntakeRowInput } from '@/services/catalog-intake';

const TEST_SECRET = 'test-preview-signing-secret-0123456789abcdef';

const FRESH_AT = new Date().toISOString();

function ebayRow(over: Partial<IntakeRowInput> = {}): IntakeRowInput {
  return {
    rowNumber: 2,
    name: 'MacBook Air 13',
    slug: 'macbook-air-13',
    brand: 'Apple',
    category: 'Laptops',
    price: '999',
    currency: 'USD',
    merchant: 'ebay',
    gtin: '719192194052',
    sku: '123456789',
    listingUrl: 'https://www.ebay.com/itm/123456789',
    ...over,
  };
}

function issue(rows: IntakeRowInput[], fetchedAt: string = FRESH_AT) {
  const issued = issuePreviewToken({ source: 'ebay-browse-api', fetchedAt, rows });
  if (!issued.ok) throw new Error(`test setup: token issue failed (${issued.reason})`);
  return issued.token;
}

describe('Phase 5 WS1 — preview token issue/verify', () => {
  beforeEach(() => {
    process.env[PREVIEW_SIGNING_SECRET_ENV] = TEST_SECRET;
  });

  afterEach(() => {
    delete process.env[PREVIEW_SIGNING_SECRET_ENV];
  });

  it('round-trips: a token issued for exact rows verifies and the decision is eligible', async () => {
    const rows = [ebayRow()];
    const token = issue(rows);
    const decision = await resolveBoundIntakeVerification({
      source: 'ebay-browse-api',
      previewToken: token,
      rows,
      fetchedAt: FRESH_AT,
    });
    expect(decision.verdict).toBe('eligible');
    expect(decision.checkedAt).toBe(FRESH_AT);
    expect(decision.binding).toBe('verified');
    expect(decision.tokenId).toBeTruthy();
  });

  it('(1) fabricated fetchedAt is rejected — the token’s signed check time governs, never the client string', async () => {
    const rows = [ebayRow()];
    const token = issue(rows);
    // The client tampers with fetchedAt (still fresh, still
    // parseable — the Phase 4 hole was exactly this string).
    const tamperedAt = new Date(Date.now() + 60_000).toISOString();
    const decision = await resolveBoundIntakeVerification({
      source: 'ebay-browse-api',
      previewToken: token,
      rows,
      fetchedAt: tamperedAt,
    });
    expect(decision.verdict).toBe('reject');
    expect(decision.checkedAt).toBeNull();
    expect(decision.binding).toContain('fetched-at-mismatch');
    const direct = await verifyPreviewToken(token, {
      source: 'ebay-browse-api',
      rows,
      fetchedAt: tamperedAt,
    });
    expect(direct.ok).toBe(false);
    if (!direct.ok) expect(direct.reason).toBe('fetched-at-mismatch');
  });

  it('(2) fabricated price is rejected — a swapped price no longer hashes to the signed rows', async () => {
    const rows = [ebayRow()];
    const token = issue(rows);
    const tampered = [ebayRow({ price: '1' })];
    const decision = await resolveBoundIntakeVerification({
      source: 'ebay-browse-api',
      previewToken: token,
      rows: tampered,
      fetchedAt: FRESH_AT,
    });
    expect(decision.verdict).toBe('reject');
    expect(decision.checkedAt).toBeNull();
    expect(decision.binding).toContain('rows-mismatch');
    expect(canonicalPreviewRowsHash(tampered)).not.toBe(canonicalPreviewRowsHash(rows));
  });

  it('(3) changed product identity after preview is rejected (name, brand and GTIN)', async () => {
    const rows = [ebayRow()];
    const token = issue(rows);
    for (const tampered of [
      [ebayRow({ name: 'MacBook Pro 14' })],
      [ebayRow({ brand: 'Samsung' })],
      [ebayRow({ gtin: '5901234123457' })],
    ]) {
      const decision = await resolveBoundIntakeVerification({
        source: 'ebay-browse-api',
        previewToken: token,
        rows: tampered,
        fetchedAt: FRESH_AT,
      });
      expect(decision.verdict).toBe('reject');
      expect(decision.checkedAt).toBeNull();
      expect(decision.binding).toContain('rows-mismatch');
    }
  });

  it('(4) changed merchant listing after preview is rejected (SKU and listing URL)', async () => {
    const rows = [ebayRow()];
    const token = issue(rows);
    for (const tampered of [
      [ebayRow({ sku: '987654321' })],
      [ebayRow({ listingUrl: 'https://www.ebay.com/itm/987654321' })],
      [ebayRow({ listingUrl: 'https://evil.example.com/itm/123456789' })],
    ]) {
      const decision = await resolveBoundIntakeVerification({
        source: 'ebay-browse-api',
        previewToken: token,
        rows: tampered,
        fetchedAt: FRESH_AT,
      });
      expect(decision.verdict).toBe('reject');
      expect(decision.checkedAt).toBeNull();
      expect(decision.binding).toContain('rows-mismatch');
    }
  });

  it('(5) expired preview is rejected — a token past its 30-minute TTL never verifies', async () => {
    const rows = [ebayRow()];
    const token = issue(rows);
    const decision = await resolveBoundIntakeVerification({
      source: 'ebay-browse-api',
      previewToken: token,
      rows,
      fetchedAt: FRESH_AT,
      now: new Date(Date.now() + PREVIEW_TOKEN_TTL_MS + 60_000),
    });
    expect(decision.verdict).toBe('reject');
    expect(decision.checkedAt).toBeNull();
    expect(decision.binding).toContain('expired-preview');
  });

  it('(6) replayed/consumed preview is rejected — single-use binding', async () => {
    const rows = [ebayRow()];
    const token = issue(rows);
    const store = createMemoryPreviewConsumptionStore();
    const isConsumed = (jti: string) => store.isConsumed(jti);
    const first = await resolveBoundIntakeVerification({
      source: 'ebay-browse-api',
      previewToken: token,
      rows,
      fetchedAt: FRESH_AT,
      isConsumed,
    });
    expect(first.verdict).toBe('eligible');
    expect(first.tokenId).toBeTruthy();
    // The route marks the token consumed after the first approve.
    store.markConsumed(first.tokenId!);
    const second = await resolveBoundIntakeVerification({
      source: 'ebay-browse-api',
      previewToken: token,
      rows,
      fetchedAt: FRESH_AT,
      isConsumed,
    });
    expect(second.verdict).toBe('reject');
    expect(second.checkedAt).toBeNull();
    expect(second.binding).toContain('already-consumed');
  });

  it('(7) mismatched preview and approval is rejected — rows from a different preview do not verify', async () => {
    const rows = [ebayRow()];
    const token = issue(rows);
    const otherRows = [
      ebayRow({ rowNumber: 3, name: 'Dell XPS 13', slug: 'dell-xps-13', sku: '555555555' }),
    ];
    const decision = await resolveBoundIntakeVerification({
      source: 'ebay-browse-api',
      previewToken: token,
      rows: otherRows,
      fetchedAt: FRESH_AT,
    });
    expect(decision.verdict).toBe('reject');
    expect(decision.checkedAt).toBeNull();
    expect(decision.binding).toContain('rows-mismatch');
  });

  it('(9) invalid price source is rejected — unknown source, source mismatch, and the pure mapper throw', async () => {
    const rows = [ebayRow()];
    // Issuing for an unknown source fails outright.
    const issued = issuePreviewToken({ source: 'bogus-source', fetchedAt: FRESH_AT, rows });
    expect(issued.ok).toBe(false);
    // A token issued for eBay does not verify under another source.
    const token = issue(rows);
    const mismatched = await verifyPreviewToken(token, {
      source: 'manual-intake',
      rows,
      fetchedAt: FRESH_AT,
    });
    expect(mismatched.ok).toBe(false);
    if (!mismatched.ok) expect(mismatched.reason).toBe('source-mismatch');
    // The approve decision rejects an unknown batch source.
    const decision = await resolveBoundIntakeVerification({
      source: 'bogus-source',
      previewToken: token,
      rows,
      fetchedAt: FRESH_AT,
    });
    expect(decision.verdict).toBe('reject');
    expect(decision.checkedAt).toBeNull();
    // The pure mapper still throws on an unknown source (pinned).
    expect(() =>
      priceVerificationForIntakeSource('bogus-source' as never, FRESH_AT)
    ).toThrow(/Unknown intake source/);
  });

  it('a tampered token payload fails the signature — no verified stamp from a forged token', async () => {
    const rows = [ebayRow()];
    const token = issue(rows);
    const [version, payload, signature] = token.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ v: 1, jti: 'forged', source: 'ebay-browse-api', fetchedAt: FRESH_AT, expiresAt: new Date(Date.now() + 600_000).toISOString(), rowsHash: canonicalPreviewRowsHash(rows), rowCount: 1 })
    ).toString('base64url');
    const forged = `${version}.${forgedPayload}.${signature}`;
    const decision = await resolveBoundIntakeVerification({
      source: 'ebay-browse-api',
      previewToken: forged,
      rows,
      fetchedAt: FRESH_AT,
    });
    expect(decision.verdict).toBe('reject');
    expect(decision.checkedAt).toBeNull();
    expect(decision.binding).toContain('bad-signature');
  });

  it('a malformed token is rejected, never verified', async () => {
    const rows = [ebayRow()];
    for (const bad of ['not-a-token', 'v1.only-two', 'v1..']) {
      const decision = await resolveBoundIntakeVerification({
        source: 'ebay-browse-api',
        previewToken: bad,
        rows,
        fetchedAt: FRESH_AT,
      });
      expect(decision.verdict).toBe('reject');
      expect(decision.checkedAt).toBeNull();
    }
    // An empty token string is "no token carried" (missing-token
    // downgrade), not a presented-but-invalid token.
    const empty = await resolveBoundIntakeVerification({
      source: 'ebay-browse-api',
      previewToken: '',
      rows,
      fetchedAt: FRESH_AT,
    });
    expect(empty.verdict).toBe('unverified');
    expect(empty.binding).toBe('missing-token');
    expect(empty.checkedAt).toBeNull();
  });

  it('no signing secret → fail-closed interim: eBay approve is UNVERIFIED, never verified', async () => {
    delete process.env[PREVIEW_SIGNING_SECRET_ENV];
    const rows = [ebayRow()];
    const decision = await resolveBoundIntakeVerification({
      source: 'ebay-browse-api',
      previewToken: null,
      rows,
      fetchedAt: FRESH_AT,
    });
    expect(decision.verdict).toBe('unverified');
    expect(decision.checkedAt).toBeNull();
    expect(decision.binding).toBe('unavailable-no-signing-secret');
    // Issuing is impossible without the secret either.
    expect(issuePreviewToken({ source: 'ebay-browse-api', fetchedAt: FRESH_AT, rows }).ok).toBe(false);
  });

  it('missing token (secret set) → UNVERIFIED downgrade, never verified', async () => {
    const rows = [ebayRow()];
    const decision = await resolveBoundIntakeVerification({
      source: 'ebay-browse-api',
      previewToken: null,
      rows,
      fetchedAt: FRESH_AT,
    });
    expect(decision.verdict).toBe('unverified');
    expect(decision.checkedAt).toBeNull();
    expect(decision.binding).toBe('missing-token');
  });

  it('manual-intake never binds and never verifies', async () => {
    const rows = [ebayRow()];
    const decision = await resolveBoundIntakeVerification({
      source: 'manual-intake',
      previewToken: null,
      rows,
      fetchedAt: FRESH_AT,
    });
    expect(decision.verdict).toBe('unverified');
    expect(decision.checkedAt).toBeNull();
    expect(decision.binding).toBe('not-applicable');
  });

  it('audit-log replay lookup finds a spent token id and misses an unspent one', async () => {
    const spentJti = 'spent-token-id';
    const client = {
      from: () => ({
        select: () => ({
          eq: () => ({
            contains: (_col: string, val: Record<string, unknown>) => ({
              limit: async () => ({
                data:
                  val.preview_token_id === spentJti ? [{ id: 'audit-1' }] : [],
                error: null,
              }),
            }),
          }),
        }),
      }),
    };
    expect(await isPreviewTokenConsumedInAuditLog(client as never, spentJti)).toBe(true);
    expect(await isPreviewTokenConsumedInAuditLog(client as never, 'fresh-token-id')).toBe(false);
  });

  it('audit-log lookup failure never blocks — it answers “not consumed” and the memory store stays primary', async () => {
    const failing = {
      from: () => ({
        select: () => ({
          eq: () => ({
            contains: () => ({
              limit: async () => {
                throw new Error('audit read boom');
              },
            }),
          }),
        }),
      }),
    };
    expect(await isPreviewTokenConsumedInAuditLog(failing as never, 'any-jti')).toBe(false);
  });
});
