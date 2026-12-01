/**
 * Affiliate-link checker — scheduled dead-link monitor (Cycle 4, M-97).
 *
 * HEAD-checks the live `merchant_products` URLs (SSRF-guarded:
 * only http(s) merchant-allowlist hosts are ever fetched — see
 * services/affiliate-link-checker.ts) and prints a summary.
 * READ-ONLY: it writes nothing to the database; flagging happens
 * in the admin data-quality view (GET /api/v1/admin/data-quality
 * ?include=dead-links) from the same checker.
 *
 * Usage (run from the repo root):
 *   npx tsx scripts/check-affiliate-links.ts
 *   npx tsx scripts/check-affiliate-links.ts --limit 50 --json
 *
 * Exit code 0 when no dead links were found, 1 when at least one
 * link is dead (CI-friendly), 2 on a fatal error (e.g. the
 * service client is unconfigured). Scheduling is the owner's
 * decision — a weekly run is enough for a catalog this size.
 */

import { createSupabaseServiceClient } from '@/lib/supabase/service';
import {
  checkAffiliateLinks,
  type AffiliateLinkCheckSummary,
} from '@/services/affiliate-link-checker';

function parseArgs(argv: string[]): { limit: number; json: boolean } {
  const get = (flag: string, fallback: string): string => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && argv[idx + 1] !== undefined ? argv[idx + 1] : fallback;
  };
  const limitRaw = get('--limit', '200');
  const limit = Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`--limit must be a positive integer, got "${limitRaw}"`);
  }
  return { limit, json: argv.includes('--json') };
}

function printSummary(summary: AffiliateLinkCheckSummary, json: boolean): void {
  if (json) {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  // eslint-disable-next-line no-console
  console.log(
    `[check-affiliate-links] checked=${summary.checked} alive=${summary.alive} ` +
      `dead=${summary.dead} errored=${summary.errored} skipped=${summary.skipped} ` +
      `at=${summary.checkedAt}`
  );
  for (const result of summary.results) {
    if (result.status === 'dead' || result.status === 'error') {
      // eslint-disable-next-line no-console
      console.log(
        `[check-affiliate-links] ${result.status.toUpperCase()} ${result.url} ` +
          `(product ${result.productId ?? 'unknown'}): ${result.error ?? `HTTP ${result.httpStatus}`}`
      );
    }
  }
  if (summary.dead === 0 && summary.errored === 0) {
    // eslint-disable-next-line no-console
    console.log('[check-affiliate-links] No dead links found.');
  }
}

async function main(): Promise<void> {
  let args: { limit: number; json: boolean };
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[check-affiliate-links] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
    return;
  }

  const supabase = createSupabaseServiceClient();
  if (!supabase) {
    // eslint-disable-next-line no-console
    console.error(
      '[check-affiliate-links] SUPABASE_SERVICE_ROLE_KEY is not configured; cannot read merchant_products.'
    );
    process.exitCode = 2;
    return;
  }

  try {
    const summary = await checkAffiliateLinks(supabase, { limit: args.limit });
    printSummary(summary, args.json);
    process.exitCode = summary.dead > 0 ? 1 : 0;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      `[check-affiliate-links] FATAL: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exitCode = 2;
  }
}

// Run as a CLI script (not when imported by tests).
if (process.argv[1]?.endsWith('check-affiliate-links.ts')) {
  void main();
}
