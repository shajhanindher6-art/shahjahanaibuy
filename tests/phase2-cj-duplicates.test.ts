/**
 * Phase 2 — in-batch duplicate-GTIN detection for the CJ feed
 * importer (lib/offers/cj-duplicates.ts + scripts/import-cj-feed.ts).
 *
 * Pure detector tests (no DB, no network) plus one dry-run
 * importer test against the Phase 1 fixture
 * (tests/fixtures/cj-sample-duplicates.csv): duplicates are
 * counted in the run stats, never dropped — two sellers can
 * legitimately list the same GTIN.
 */
import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { countDuplicateGtinRows, findDuplicateGtins } from '@/lib/offers/cj-duplicates';
import { importCjFeed } from '@/scripts/import-cj-feed';

describe('findDuplicateGtins — pure detector', () => {
  it('finds a GTIN that appears twice, with the later index', () => {
    const groups = findDuplicateGtins([
      { gtin: '719192194052' },
      { gtin: '883929165605' },
      { gtin: '719192194052' },
    ]);
    expect(groups).toEqual([
      { gtin: '719192194052', firstIndex: 0, duplicateIndices: [2] },
    ]);
  });

  it('counts three occurrences of one GTIN as two duplicate rows', () => {
    const rows = [
      { gtin: '4006381333931' },
      { gtin: '4006381333931' },
      { gtin: '4006381333931' },
    ];
    expect(findDuplicateGtins(rows)).toHaveLength(1);
    expect(findDuplicateGtins(rows)[0].duplicateIndices).toEqual([1, 2]);
    expect(countDuplicateGtinRows(rows)).toBe(2);
  });

  it('normalizes GTINs (spaces/hyphens) before comparing', () => {
    const groups = findDuplicateGtins([
      { gtin: '7191 9219 4052' },
      { gtin: '719192194052' },
    ]);
    expect(groups).toHaveLength(1);
    expect(countDuplicateGtinRows([{ gtin: '7191 9219 4052' }, { gtin: '719192194052' }])).toBe(1);
  });

  it('ignores rows without a GTIN', () => {
    expect(findDuplicateGtins([{ gtin: null }, { gtin: null }, { gtin: '4006381333931' }])).toEqual(
      []
    );
  });

  it('ignores GTINs that fail GS1 validation (not an identity match)', () => {
    // 036000291453 has a bad check digit — two rows carrying it
    // are two bad values, not two listings of one product.
    expect(
      countDuplicateGtinRows([{ gtin: '036000291453' }, { gtin: '036000291453' }])
    ).toBe(0);
  });

  it('returns no groups when every GTIN is unique', () => {
    expect(
      findDuplicateGtins([{ gtin: '719192194052' }, { gtin: '883929165605' }])
    ).toEqual([]);
  });
});

describe('importCjFeed --dry-run — duplicate GTINs are counted, not dropped', () => {
  it('reports duplicateGtins on the Phase 1 fixture (5 rows, 1 duplicate GTIN)', async () => {
    const fixture = path.join(process.cwd(), 'tests/fixtures/cj-sample-duplicates.csv');
    const stats = await importCjFeed({
      file: fixture,
      network: 'cj',
      advertiserId: '3992613',
      advertiserName: 'DHGate',
      limit: 0,
      onlyWithGtin: false,
      dryRun: true,
    });
    expect(stats.processed).toBe(5);
    expect(stats.accepted).toBe(5);
    expect(stats.wouldUpsert).toBe(5);
    // GTIN 719192194052 appears in rows 1 and 3 — one duplicate row.
    expect(stats.duplicateGtins).toBe(1);
  });
});
