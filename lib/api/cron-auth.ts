/**
 * Timing-safe CRON_SECRET comparison (Section 17, Stage G, audit §4 #11).
 *
 * The six CRON_SECRET-protected cron routes used to compare the
 * `Authorization` header with a plain `!==` string compare. A plain
 * compare leaks the first differing byte position through timing;
 * the smart-home webhook already uses `timingSafeEqual`
 * (lib/smart-home-agent.ts:80-92) and these routes now follow the
 * same pattern: an equal-length guard (timingSafeEqual throws on
 * unequal lengths) plus a constant-time compare of the full
 * `Bearer <secret>` value.
 *
 * Fail-closed throughout: an unset/empty secret never authorizes,
 * and a missing or non-string header never authorizes.
 */

import { timingSafeEqual } from 'node:crypto';

/**
 * Cycle 4 (M-37 sub-fix) — minimum CRON_SECRET length, enforced
 * at the single choke point every cron route shares. A short
 * secret is brute-forceable and, worse, the timing-safe compare
 * is meaningless if the secret has no entropy: anything under
 * 32 chars is rejected outright (fail-closed), the same way an
 * unset secret is. The owner procedure is documented in
 * docs/DEPLOYMENT.md ("Cron jobs" — generate with
 * `openssl rand -hex 32`, set the same value in Vercel
 * Production and in cron-job.org, then verify a 200).
 * docs/DEPLOYMENT.md already states "≥32 chars" in the env
 * table; this is the code half of that rule.
 */
export const CRON_SECRET_MIN_LENGTH = 32;

/** True when the secret is a usable cron secret: a string of at least 32 chars. */
export function isValidCronSecret(secret: string | null | undefined): boolean {
  return typeof secret === 'string' && secret.length >= CRON_SECRET_MIN_LENGTH;
}

/** Minimal shape of what the routes pass in — a NextRequest satisfies this. */
export interface CronAuthorizedRequest {
  headers: {
    get(name: string): string | null;
  };
}

/**
 * Constant-time check of one `Authorization` header value against
 * one CRON_SECRET value. Returns false (never throws) for a missing
 * secret, a missing/non-string header, or any mismatch — including
 * a length mismatch, which is rejected before timingSafeEqual.
 * A secret shorter than CRON_SECRET_MIN_LENGTH (32) is rejected
 * outright (M-37 sub-fix): a short secret is fail-closed, never
 * accepted, so a weak or placeholder value can never authorize
 * a cron call.
 */
export function isValidCronAuthorization(
  authorization: string | null | undefined,
  cronSecret: string | null | undefined
): boolean {
  try {
    if (!isValidCronSecret(cronSecret)) return false;
    if (typeof authorization !== 'string' || authorization === '') return false;
    const expected = `Bearer ${cronSecret}`;
    if (authorization.length !== expected.length) return false;
    return timingSafeEqual(
      Buffer.from(authorization, 'utf8'),
      Buffer.from(expected, 'utf8')
    );
  } catch {
    return false;
  }
}

/**
 * Cron authorization for a route request: reads CRON_SECRET from
 * the environment and timing-safe-compares it against the request's
 * `Authorization` header. False when the secret is unset.
 */
export function isCronAuthorized(request: CronAuthorizedRequest): boolean {
  return isValidCronAuthorization(
    request.headers.get('authorization'),
    process.env.CRON_SECRET
  );
}
