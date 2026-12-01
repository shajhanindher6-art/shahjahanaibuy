/**
 * Phase 5, WS1 (C1) — server-side preview → approve binding.
 *
 * THE PROBLEM (C1 residual, Phase 4 audit §B4/§C1): the intake
 * approve step stamped a product `verified` from a client-carried
 * `fetchedAt` string and client-carried rows. Nothing tied the
 * approved price, currency, source, merchant listing, or check
 * time to the preview the server actually produced: a fabricated
 * in-window `fetchedAt`, a swapped price, or a different listing
 * all verified. There was no server-side preview record at all —
 * the eBay preview route returned listings + `fetchedAt` to the
 * browser and the browser sent them back unchecked.
 *
 * THE BINDING: the server preview route issues a short-lived,
 * HMAC-signed preview token over the EXACT rows it reviewed
 * (canonical SHA-256 hash), the preview check time, and the
 * source. Approve verifies the signature, the expiry, and that
 * the submitted rows hash to the signed hash — any fabricated
 * price, currency, source, merchant listing, identity field, or
 * check time fails verification. Only a verified binding makes a
 * row *eligible* for verification; eligibility still does not
 * confer `verified` — the 9-point gate (`markProductVerified`,
 * run on the live rows after insert) is the only thing that
 * stamps `verified`.
 *
 * FAIL-CLOSED INTERIM (no migration, no secret yet):
 * - The signing secret is `INTAKE_PREVIEW_SIGNING_SECRET`
 *   (server-only, min 32 chars, read at call time from
 *   process.env — never logged, never committed, never given a
 *   fallback). Key separation is deliberate: the Supabase
 *   service-role key is a database bearer credential and is NOT
 *   reused as an HMAC key. Until the owner sets the secret, the
 *   preview route cannot issue tokens and approve treats every
 *   eBay batch as UNVERIFIED (never verified) — see
 *   `resolveBoundIntakeVerification`. That interim is the safe
 *   behaviour, and the signed binding is BLOCKED BY OWNER until
 *   the secret exists (exact requirement in the WS1 evidence
 *   report).
 * - Single-use is durable once the owner applies the
 *   `intake_preview_bindings` migration (WS1 evidence report
 *   §2(b)): `claimPreviewBindingConsumed` performs the atomic
 *   conditional UPDATE at approve reserve time, and the preview
 *   route records the binding row at issue time (a failed record
 *   means no token is issued). Until the DDL lands, the claim
 *   fails CLOSED (503 table-missing, nothing inserted) — there is
 *   deliberately no fallback to memory-only consumption. The
 *   in-process consumption store plus the best-effort lookup in
 *   `admin_audit_logs` remain only as a fast path / pre-check at
 *   verify time; they are never again the authority.
 *   (Phase 5.5, Task D — dependency order: secret → DDL → this
 *   wiring → approve test → migration 045, which gates the
 *   visible verified outcome.)
 *
 * SERVER-ONLY: this module imports `node:crypto` and must never
 * be imported by client components (unlike
 * services/price-verification.ts, which is client-imported).
 * Only the admin server routes import it.
 */

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { EBAY_INTAKE_SOURCE, INTAKE_SOURCE } from '@/lib/intake-sources';
import { resolveIntakeDataFreshness } from '@/services/intake-evidence';
import { logger } from '@/lib/config/logger';
import type { AnySupabaseClient } from '@/lib/supabase/types';
import type { IntakeRowInput } from '@/services/catalog-intake';

/** How long a preview token stays approvable after issue. */
export const PREVIEW_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes

/** Minimum length for the signing secret (fail-closed below it). */
export const PREVIEW_SIGNING_SECRET_MIN_LENGTH = 32;

/** Env var holding the preview-signing secret (server-only). */
export const PREVIEW_SIGNING_SECRET_ENV = 'INTAKE_PREVIEW_SIGNING_SECRET';

/** Sources a preview binding may ever cover. Manual intake is never bound. */
export const BINDABLE_INTAKE_SOURCES = [EBAY_INTAKE_SOURCE] as const;

/**
 * Read the signing secret at call time (never cached: a rotated
 * secret must take effect without a redeploy of this module, and
 * tests set it after import). Returns undefined when unset or
 * too short — callers treat that as "no verifiable binding",
 * never as an error to work around. NAMES ONLY: the value is
 * never logged.
 */
export function getPreviewSigningSecret(): string | undefined {
  const raw = process.env[PREVIEW_SIGNING_SECRET_ENV];
  if (typeof raw !== 'string' || raw.trim().length < PREVIEW_SIGNING_SECRET_MIN_LENGTH) {
    return undefined;
  }
  return raw;
}

/**
 * Canonical JSON: object keys sorted recursively, `undefined`
 * dropped (same as JSON.stringify), array order preserved. The
 * rows hash must be identical for the rows the preview route
 * issued and the rows the approve call submits — both sides pass
 * through a JSON round-trip (the token is issued over the
 * in-memory rows, the client sends back the JSON-parsed copy),
 * so the hash input is normalised through JSON first.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  const parts = keys.map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`
  );
  return `{${parts.join(',')}}`;
}

/** SHA-256 hex of the canonical JSON of the exact preview rows. */
export function canonicalPreviewRowsHash(rows: IntakeRowInput[]): string {
  const roundTripped: unknown = JSON.parse(JSON.stringify(rows ?? []));
  return createHash('sha256').update(canonicalJson(roundTripped), 'utf8').digest('hex');
}

export interface PreviewTokenPayload {
  /** Token format version. */
  v: 1;
  /** Unique token id — the single-use key. */
  jti: string;
  /** Bound intake source (only 'ebay-browse-api' today). */
  source: string;
  /** ISO time the preview price was actually checked (server time). */
  fetchedAt: string;
  /** ISO expiry — approve after this is rejected, never downgraded. */
  expiresAt: string;
  /** SHA-256 of the canonical preview rows. */
  rowsHash: string;
  /** Row count — a cheap mismatch signal before hashing. */
  rowCount: number;
}

function base64urlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function base64urlDecode(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}

export type IssuePreviewTokenResult =
  | {
      ok: true;
      token: string;
      jti: string;
      expiresAt: string;
    }
  | { ok: false; reason: string };

/**
 * Issue a signed preview token for the exact rows the server
 * just reviewed. Fails (never throws) when there is no usable
 * signing secret, the source is not bindable, or the check time
 * is not a real recent check — the caller then returns the
 * preview WITHOUT a token and the UI warns that approve will
 * insert UNVERIFIED rows.
 */
export function issuePreviewToken(input: {
  source: string;
  fetchedAt: string;
  rows: IntakeRowInput[];
  now?: Date;
}): IssuePreviewTokenResult {
  const now = input.now ?? new Date();
  const secret = getPreviewSigningSecret();
  if (!secret) {
    return {
      ok: false,
      reason: `no-signing-secret (${PREVIEW_SIGNING_SECRET_ENV} unset or shorter than ${PREVIEW_SIGNING_SECRET_MIN_LENGTH} chars)`,
    };
  }
  if (!BINDABLE_INTAKE_SOURCES.includes(input.source as (typeof BINDABLE_INTAKE_SOURCES)[number])) {
    return { ok: false, reason: `source-not-bindable: ${input.source}` };
  }
  const checkedAt = resolveIntakeDataFreshness(input.source, input.fetchedAt);
  if (checkedAt === null) {
    return { ok: false, reason: 'fetched-at-not-a-recent-check' };
  }
  const payload: PreviewTokenPayload = {
    v: 1,
    jti: randomUUID(),
    source: input.source,
    fetchedAt: checkedAt,
    expiresAt: new Date(now.getTime() + PREVIEW_TOKEN_TTL_MS).toISOString(),
    rowsHash: canonicalPreviewRowsHash(input.rows),
    rowCount: input.rows.length,
  };
  const encoded = base64urlEncode(JSON.stringify(payload));
  const signature = createHmac('sha256', secret)
    .update(`v1.${encoded}`, 'utf8')
    .digest('base64url');
  return { ok: true, token: `v1.${encoded}.${signature}`, jti: payload.jti, expiresAt: payload.expiresAt };
}

export type VerifyPreviewTokenResult =
  | { ok: true; binding: PreviewTokenPayload }
  | { ok: false; reason: string };

function hmacMatches(secret: string, signingInput: string, signatureB64: string): boolean {
  const expected = createHmac('sha256', secret).update(signingInput, 'utf8').digest();
  let presented: Buffer;
  try {
    presented = base64urlDecode(signatureB64);
  } catch {
    return false;
  }
  if (presented.length !== expected.length) return false;
  return timingSafeEqual(presented, expected);
}

/**
 * Verify a preview token against the rows + source + check time
 * the approve call submits. Pure except for the injected
 * `isConsumed` check (single-use). Every failure names its
 * reason; a failure is a REJECT at the approve boundary, never
 * a silent downgrade — a presented token that does not verify is
 * evidence of tampering or staleness, not of a missing capability
 * (a missing token is the downgrade case, handled by
 * `resolveBoundIntakeVerification`).
 */
export async function verifyPreviewToken(
  token: string,
  expected: {
    source: string;
    rows: IntakeRowInput[];
    fetchedAt?: string | null;
    now?: Date;
    isConsumed?: (jti: string) => Promise<boolean> | boolean;
  }
): Promise<VerifyPreviewTokenResult> {
  const now = expected.now ?? new Date();
  const secret = getPreviewSigningSecret();
  if (!secret) {
    return { ok: false, reason: 'no-signing-secret' };
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) {
    return { ok: false, reason: 'malformed-token' };
  }
  const signingInput = `v1.${parts[1]}`;
  if (!hmacMatches(secret, signingInput, parts[2])) {
    return { ok: false, reason: 'bad-signature' };
  }
  let payload: PreviewTokenPayload;
  try {
    payload = JSON.parse(base64urlDecode(parts[1]).toString('utf8')) as PreviewTokenPayload;
  } catch {
    return { ok: false, reason: 'malformed-token' };
  }
  if (
    payload.v !== 1 ||
    typeof payload.jti !== 'string' ||
    typeof payload.source !== 'string' ||
    typeof payload.fetchedAt !== 'string' ||
    typeof payload.expiresAt !== 'string' ||
    typeof payload.rowsHash !== 'string' ||
    typeof payload.rowCount !== 'number'
  ) {
    return { ok: false, reason: 'malformed-token' };
  }
  if (payload.source !== expected.source) {
    return { ok: false, reason: 'source-mismatch' };
  }
  if (new Date(payload.expiresAt).getTime() <= now.getTime()) {
    return { ok: false, reason: 'expired-preview' };
  }
  if (expected.fetchedAt !== undefined && expected.fetchedAt !== null) {
    if (expected.fetchedAt !== payload.fetchedAt) {
      return { ok: false, reason: 'fetched-at-mismatch' };
    }
  }
  if (expected.rows.length !== payload.rowCount) {
    return { ok: false, reason: 'row-count-mismatch' };
  }
  if (canonicalPreviewRowsHash(expected.rows) !== payload.rowsHash) {
    return { ok: false, reason: 'rows-mismatch' };
  }
  // The bound check time must still be a real recent check at
  // approve time — the token TTL already bounds it to 30
  // minutes, and this re-checks the outer 7-day freshness rule
  // so a token can never outlive the evidence it binds.
  if (resolveIntakeDataFreshness(payload.source, payload.fetchedAt) === null) {
    return { ok: false, reason: 'fetched-at-out-of-window' };
  }
  if (expected.isConsumed) {
    let consumed = false;
    try {
      consumed = await expected.isConsumed(payload.jti);
    } catch (err) {
      logger.warn('verifyPreviewToken: consumption check failed, treating as not consumed', {
        error: String(err),
      });
      consumed = false;
    }
    if (consumed) {
      return { ok: false, reason: 'already-consumed' };
    }
  }
  return { ok: true, binding: payload };
}

/** Single-use store: `isConsumed` + `markConsumed` for a token id. */
export interface PreviewConsumptionStore {
  isConsumed(jti: string): boolean;
  markConsumed(jti: string): void;
}

/** In-process single-use store (per server instance — see module header). */
export function createMemoryPreviewConsumptionStore(): PreviewConsumptionStore {
  const consumed = new Set<string>();
  return {
    isConsumed: (jti: string) => consumed.has(jti),
    markConsumed: (jti: string) => {
      consumed.add(jti);
    },
  };
}

let processStore: PreviewConsumptionStore | null = null;

/** Process-wide in-memory store used by the intake route. */
export function getProcessPreviewConsumptionStore(): PreviewConsumptionStore {
  if (!processStore) processStore = createMemoryPreviewConsumptionStore();
  return processStore;
}

/**
 * Best-effort cross-instance replay check against the existing
 * `admin_audit_logs` table: a prior approve records its token id
 * as `preview_token_id` in the audit details, so a token already
 * spent by another instance is visible here. Never throws and
 * never blocks on a read failure (the in-process store is the
 * primary guard) — a failed lookup logs and answers "not
 * consumed". The durable, race-free version is the migration in
 * the WS1 evidence report.
 */
export async function isPreviewTokenConsumedInAuditLog(
  supabase: AnySupabaseClient,
  jti: string
): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from('admin_audit_logs')
      .select('id')
      .eq('action', 'catalog_intake_approve')
      .contains('details', { preview_token_id: jti })
      .limit(1);
    if (error) {
      logger.warn('isPreviewTokenConsumedInAuditLog: lookup failed, treating as not consumed', {
        error: error.message,
      });
      return false;
    }
    return (data ?? []).length > 0;
  } catch (err) {
    logger.warn('isPreviewTokenConsumedInAuditLog: lookup threw, treating as not consumed', {
      error: String(err),
    });
    return false;
  }
}

export type BoundIntakeVerdict = 'eligible' | 'unverified' | 'reject';

// ---------------------------------------------------------------------------
// Phase 5.5, Task D (C1) — durable atomic database claim.
//
// DEPENDENCY ORDER (secret → DDL → this wiring → approve test → 045):
//  1. Secret (owner, Vercel): INTAKE_PREVIEW_SIGNING_SECRET, min 32 chars.
//  2. DDL (owner, Supabase SQL editor, after pg_dump): the
//     `intake_preview_bindings` table from ~/workspace/PHASE5_WS1_EVIDENCE.md
//     §2(b) — columns jti (uuid PK) + source + fetched_at + expires_at +
//     rows_hash + row_count + issued_by + consumed_at + created_at, RLS
//     enabled with ZERO policies (service-role only). This code assumes
//     EXACTLY that schema and invents nothing beyond it.
//  3. Wiring (this file + the two routes): record at issue time, claim
//     at reserve time. No migration is applied by this change.
//  4. Approve test (owner, one small eBay batch): valid token → verified;
//     replay → 400; expired → 400; no-secret → UNVERIFIED-only.
//  5. Migration 045 (owner, separate step, its own order + pre-check):
//     gates the VISIBLE outcome — until 045 lands the gate reports
//     columnsMissing and rows stay UNVERIFIED even with a valid claim.
//
// THE CLAIM: a single conditional UPDATE through the Supabase JS
// client (no raw SQL exists in server code) —
//   UPDATE intake_preview_bindings SET consumed_at = now()
//    WHERE jti = $1 AND consumed_at IS NULL RETURNING jti
// Postgres serializes concurrent claims on the row lock, so exactly
// one approve ever claims a token — across instances, not just
// inside one process. The in-process memory store stays a
// non-authoritative fast path only; it never again decides alone.
//
// FAIL CLOSED: a missing table (42P01), a missing row, a database
// error, or a lost race NEVER falls back to memory-only security —
// the approve is rejected (400 already-consumed / not-recorded,
// 503 table-missing / claim-unavailable) and nothing is inserted.
// The token itself is NEVER stored (only its id + binding facts)
// and NEVER logged — logs carry at most an 8-char jti prefix.
// ---------------------------------------------------------------------------

/** Supabase table holding the durable single-use preview bindings (WS1 DDL §2(b)). */
export const PREVIEW_BINDINGS_TABLE = 'intake_preview_bindings';

/** Postgres "undefined table" — the bindings DDL has not been applied yet. */
const POSTGRES_UNDEFINED_TABLE = '42P01';

/** The binding facts recorded at issue time (one row per issued token). */
export interface PreviewBindingRecord {
  jti: string;
  source: string;
  fetchedAt: string;
  expiresAt: string;
  rowsHash: string;
  rowCount: number;
  issuedBy: string;
}

export type RecordPreviewBindingResult =
  | { ok: true }
  | { ok: false; error: string };

/**
 * Record a binding row at issue time (called by the eBay preview
 * route immediately after `issuePreviewToken` succeeds). Never
 * throws. A failed insert means the token must NOT be issued —
 * the caller returns the preview WITHOUT a token (fail closed:
 * issuing a token whose consumption cannot be durably recorded
 * would silently downgrade the single-use guarantee).
 */
export async function recordPreviewBinding(
  supabase: AnySupabaseClient,
  binding: PreviewBindingRecord
): Promise<RecordPreviewBindingResult> {
  try {
    const { error } = await supabase.from(PREVIEW_BINDINGS_TABLE).insert({
      jti: binding.jti,
      source: binding.source,
      fetched_at: binding.fetchedAt,
      expires_at: binding.expiresAt,
      rows_hash: binding.rowsHash,
      row_count: binding.rowCount,
      issued_by: binding.issuedBy,
      consumed_at: null,
    });
    if (error) {
      return { ok: false, error: error.message };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export type ClaimPreviewBindingResult =
  | { claimed: true }
  | {
      claimed: false;
      reason:
        | 'already-consumed'
        | 'binding-not-recorded'
        | 'bindings-table-missing'
        | 'claim-unavailable';
      error?: string;
    };

/**
 * Short, non-secret prefix of a token id for logs. The token value
 * itself is never logged anywhere in this module.
 */
function jtiPrefix(jti: string): string {
  return jti.slice(0, 8);
}

/**
 * Atomically claim a preview binding for consumption — the
 * authority for single-use, called at reservation time (the intake
 * approve route, where the memory `markConsumed` sits today), NOT
 * at verification time (claiming during verify would burn a token
 * on a check that might never lead to an approve).
 *
 * The diagnostic read first distinguishes "row exists, already
 * consumed" from "row never recorded" (the UPDATE alone returns 0
 * rows for both). The read is diagnostic only: the
 * `UPDATE … WHERE consumed_at IS NULL` is the only claim, and two
 * concurrent claims both reading NULL still serialize on the
 * UPDATE — exactly one returns the row. Never throws; every
 * failure mode is a fail-closed `{ claimed: false }`.
 */
export async function claimPreviewBindingConsumed(
  supabase: AnySupabaseClient,
  jti: string
): Promise<ClaimPreviewBindingResult> {
  try {
    const { data: row, error: readError } = await supabase
      .from(PREVIEW_BINDINGS_TABLE)
      .select('jti, consumed_at')
      .eq('jti', jti)
      .maybeSingle();
    if (readError) {
      if (readError.code === POSTGRES_UNDEFINED_TABLE) {
        return {
          claimed: false,
          reason: 'bindings-table-missing',
          error: readError.message,
        };
      }
      logger.warn('claimPreviewBindingConsumed: binding lookup failed', {
        jti: jtiPrefix(jti),
        error: readError.message,
      });
      return { claimed: false, reason: 'claim-unavailable', error: readError.message };
    }
    if (!row) {
      return { claimed: false, reason: 'binding-not-recorded' };
    }
    const existing = row as { jti: string; consumed_at: string | null };
    if (existing.consumed_at) {
      return { claimed: false, reason: 'already-consumed' };
    }
    const { data: claimedRows, error: claimError } = await supabase
      .from(PREVIEW_BINDINGS_TABLE)
      .update({ consumed_at: new Date().toISOString() })
      .eq('jti', jti)
      .is('consumed_at', null)
      .select('jti');
    if (claimError) {
      if (claimError.code === POSTGRES_UNDEFINED_TABLE) {
        return {
          claimed: false,
          reason: 'bindings-table-missing',
          error: claimError.message,
        };
      }
      logger.warn('claimPreviewBindingConsumed: atomic claim failed', {
        jti: jtiPrefix(jti),
        error: claimError.message,
      });
      return { claimed: false, reason: 'claim-unavailable', error: claimError.message };
    }
    const claimed = (claimedRows as Array<{ jti: string }> | null) ?? [];
    if (claimed.length === 0) {
      // A concurrent claim won the race between the read above
      // and this UPDATE — the token is spent.
      return { claimed: false, reason: 'already-consumed' };
    }
    return { claimed: true };
  } catch (err) {
    logger.warn('claimPreviewBindingConsumed: claim threw', {
      jti: jtiPrefix(jti),
      error: String(err),
    });
    return { claimed: false, reason: 'claim-unavailable', error: String(err) };
  }
}

export interface BoundIntakeDecision {
  /** 'eligible': the binding verified — the gate MAY confer verified. */
  verdict: BoundIntakeVerdict;
  /** The server-signed check time, or null when there is none to trust. */
  checkedAt: string | null;
  /** Short binding status for the response + audit log. */
  binding: string;
  /** Human-readable reason for the verdict. */
  reason: string;
  /** Token id, when a token was presented and parsed. */
  tokenId?: string;
}

/**
 * The approve-boundary decision. The route calls this BEFORE
 * inserting anything and acts on the verdict:
 * - 'eligible' → insert UNVERIFIED first, then let the 9-point
 *   gate (`markProductVerified`) confer `verified` on the live
 *   rows; `checkedAt` is the TOKEN's signed check time, never
 *   the client's `fetchedAt`.
 * - 'unverified' → insert UNVERIFIED (manual-intake semantics):
 *   no token was presented, or no signing secret exists to
 *   verify one. The batch still inserts — an admin explicitly
 *   approved it — but nothing about it may read as live-checked.
 * - 'reject' → return 400, insert NOTHING: a token was presented
 *   and failed verification (bad signature, expired, mismatched
 *   rows, replayed). A presented-but-invalid token is evidence
 *   of tampering, not of a missing capability.
 */
export async function resolveBoundIntakeVerification(input: {
  source: string;
  previewToken?: string | null;
  rows: IntakeRowInput[];
  fetchedAt?: string | null;
  now?: Date;
  isConsumed?: (jti: string) => Promise<boolean> | boolean;
}): Promise<BoundIntakeDecision> {
  if (input.source === INTAKE_SOURCE) {
    return {
      verdict: 'unverified',
      checkedAt: null,
      binding: 'not-applicable',
      reason: 'manual-intake prices are typed in, never checked live — always unverified',
    };
  }
  if (input.source !== EBAY_INTAKE_SOURCE) {
    return {
      verdict: 'reject',
      checkedAt: null,
      binding: 'unknown-source',
      reason: `Unknown intake source "${input.source}" — cannot assign a verification status`,
    };
  }
  if (!input.previewToken) {
    if (!getPreviewSigningSecret()) {
      return {
        verdict: 'unverified',
        checkedAt: null,
        binding: 'unavailable-no-signing-secret',
        reason:
          `No verifiable preview binding: ${PREVIEW_SIGNING_SECRET_ENV} is not set ` +
          '(owner-gated) — eBay rows insert UNVERIFIED, never verified',
      };
    }
    return {
      verdict: 'unverified',
      checkedAt: null,
      binding: 'missing-token',
      reason: 'No preview token was carried — eBay rows insert UNVERIFIED, never verified',
    };
  }
  const verified = await verifyPreviewToken(input.previewToken, {
    source: input.source,
    rows: input.rows,
    fetchedAt: input.fetchedAt ?? null,
    now: input.now,
    isConsumed: input.isConsumed,
  });
  if (!verified.ok) {
    return {
      verdict: 'reject',
      checkedAt: null,
      binding: `rejected-${verified.reason}`,
      reason: `Preview binding failed verification (${verified.reason}) — approve rejected, nothing inserted`,
    };
  }
  return {
    verdict: 'eligible',
    checkedAt: verified.binding.fetchedAt,
    binding: 'verified',
    reason: 'Preview token verified: rows, source and check time match the server-issued preview',
    tokenId: verified.binding.jti,
  };
}
