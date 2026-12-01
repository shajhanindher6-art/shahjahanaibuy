/**
 * Cycle 4 (M-96) — CJ importers default to dry-run.
 *
 * A bare invocation of either importer must parse + filter only
 * and write nothing; a database write needs the explicit --live
 * flag (plus the existing CJ_PSA_APPROVED / is_public_live
 * gates, which are untouched here). --dry-run is still accepted
 * for backward compatibility and changes nothing.
 */
import { describe, expect, it } from 'vitest';
import { parseArgs as parseFeedArgs } from '@/scripts/import-cj-feed';
import { parseArgs as parseGraphqlArgs } from '@/scripts/import-cj-graphql';

describe('import-cj-feed parseArgs — dry-run is the default (M-96)', () => {
  const file = ['--file', 'tests/fixtures/cj-sample-shopping.csv'];

  it('defaults to dry-run with no live flag', () => {
    expect(parseFeedArgs(file).dryRun).toBe(true);
  });

  it('--dry-run is still accepted and stays dry-run', () => {
    expect(parseFeedArgs([...file, '--dry-run']).dryRun).toBe(true);
  });

  it('--live turns dry-run off', () => {
    expect(parseFeedArgs([...file, '--live']).dryRun).toBe(false);
  });

  it('--live wins over --dry-run when both are passed', () => {
    expect(parseFeedArgs([...file, '--dry-run', '--live']).dryRun).toBe(false);
  });
});

describe('import-cj-graphql parseArgs — dry-run is the default (M-96)', () => {
  it('defaults to dry-run with no live flag', () => {
    expect(parseGraphqlArgs([]).dryRun).toBe(true);
    expect(parseGraphqlArgs(['--limit', '10']).dryRun).toBe(true);
  });

  it('--probe stays dry-run (no upsert) with or without --live', () => {
    expect(parseGraphqlArgs(['--probe']).dryRun).toBe(true);
    expect(parseGraphqlArgs(['--probe']).probe).toBe(true);
  });

  it('--live turns dry-run off', () => {
    expect(parseGraphqlArgs(['--live']).dryRun).toBe(false);
  });
});
