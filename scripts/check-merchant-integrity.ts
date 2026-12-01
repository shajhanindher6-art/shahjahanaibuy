/**
 * Merchant integrity check — READ-ONLY.
 *
 * Runs the orphan detector from services/merchant-integrity.ts
 * against the live database and reports how many
 * `merchant_products` rows dangle (their `product_id` matches no
 * live `products` row) plus whether the `product_id` foreign key
 * is present live.
 *
 * SELECT-ONLY BY CONSTRUCTION: this file issues read queries only
 * and performs no writes of any kind. The test
 * tests/phase2-merchant-integrity.test.ts pins that by reading
 * this file's source. It never touches credentials beyond the
 * standard service client (SUPABASE_SERVICE_ROLE_KEY, read from
 * env by lib/supabase/service.ts) and prints no secret values.
 *
 * FK presence cannot be read through the PostgREST client
 * (`pg_constraint` is not an exposed table), so the report says
 * "unknown" unless the operator supplies it: run
 * MERCHANT_INTEGRITY_FK_CHECK_SQL in the SQL Editor first, then
 * pass --fk-present or --fk-absent. An unknown FK is reported
 * as unknown, never guessed.
 *
 * Run it (owner machine or any env with the service key):
 *   npm run check:merchant-integrity
 *   npx tsx scripts/check-merchant-integrity.ts --out ./tmp/merchant-integrity.json
 *   npx tsx scripts/check-merchant-integrity.ts --fk-present
 *
 * Flags:
 *   --out <path>      also write the JSON report to this file
 *   --fk-present      record that the product FK exists live
 *                     (from the SQL Editor query)
 *   --fk-absent       record that the product FK is missing live
 *                     (from the SQL Editor query)
 *
 * Exit code 0 on a completed report (even when orphans are
 * found — it is a report, not a gate), 1 on a fatal error (no
 * service client, unreadable merchant_products table).
 */

import fs from 'node:fs';
import path from 'node:path';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import {
  checkMerchantIntegrity,
  type MerchantIntegrityReport,
} from '@/services/merchant-integrity';

interface CheckOptions {
  out?: string;
  fkPresent?: boolean | null;
}

function parseArgs(argv: string[]): CheckOptions {
  const opts: CheckOptions = {};
  const outIdx = argv.indexOf('--out');
  if (outIdx >= 0 && argv[outIdx + 1]) opts.out = argv[outIdx + 1];
  if (argv.includes('--fk-present')) opts.fkPresent = true;
  if (argv.includes('--fk-absent')) opts.fkPresent = false;
  return opts;
}

function printHumanSummary(report: MerchantIntegrityReport): void {
  // eslint-disable-next-line no-console
  console.log(
    `[merchant-integrity] ${report.totalListings} listings read, ` +
      `${report.reachableListings} reachable, ${report.orphanCount} orphan ` +
      `(product_id matches no live product). FK present: ` +
      (report.fkPresent === null ? 'UNKNOWN — run the SQL below in the SQL Editor' : String(report.fkPresent))
  );
  if (report.orphanProductIds.length > 0) {
    // eslint-disable-next-line no-console
    console.log(
      `[merchant-integrity] orphan product_ids (sample, max 50): ${report.orphanProductIds.join(', ')}`
    );
  }
  if (report.fkPresent === null) {
    // eslint-disable-next-line no-console
    console.log(`[merchant-integrity] FK check SQL: ${report.fkCheckSql}`);
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const supabase = createSupabaseServiceClient();
  if (!supabase) {
    throw new Error(
      'Supabase service client is not configured (SUPABASE_SERVICE_ROLE_KEY is missing). ' +
        'Set the key in the shell env and re-run — the script reads only.'
    );
  }
  const report = await checkMerchantIntegrity(
    supabase as unknown as Parameters<typeof checkMerchantIntegrity>[0],
    { fkPresent: opts.fkPresent ?? null }
  );
  printHumanSummary(report);
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    // eslint-disable-next-line no-console
    console.log(`[merchant-integrity] JSON report written to ${outPath}`);
  } else {
    // eslint-disable-next-line no-console
    console.log(`[merchant-integrity] JSON: ${JSON.stringify(report)}`);
  }
}

// Run as a CLI script (not when imported by tests).
if (process.argv[1]?.endsWith('check-merchant-integrity.ts')) {
  main().catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.error(
      `[merchant-integrity] FATAL: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  });
}
