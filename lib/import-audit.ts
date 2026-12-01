/**
 * Phase 2 — import audit-log record (pure record-keeping).
 *
 * Pure functions, no DB, no network.
 *
 * The biggest gap in the import path (Phase 2 inspection C):
 * there is no durable audit log for any import — the CJ importer
 * and the CSV loader report per-run stats to the console only.
 * A failed or partial import leaves no record of which file was
 * processed, how many rows were accepted / rejected / skipped,
 * which rows failed and why, or whether the same file was already
 * imported. An import that runs twice is indistinguishable from
 * one that ran once.
 *
 * This module is the pure record layer: it builds and finalizes
 * an import-run record and derives a deterministic idempotency
 * key (source + file name + file date) so a re-run of the same
 * file is detectable before any row is written.
 *
 * It is deliberately storage-free: the DB table design (with the
 * SQL, marked DO NOT APPLY — a migration is owner-gated) lives
 * in docs/import-audit-log-design.md. The importer wires these
 * functions to that table when the migration exists.
 */

export type ImportRunStatus = 'running' | 'completed' | 'failed';

export interface ImportRowError {
  /** 0-based row index in the source file. */
  rowIndex: number;
  /** The row's external id when known (never a secret). */
  externalId?: string;
  /** Why the row was rejected or skipped. */
  reason: string;
}

export interface ImportRunRecord {
  /** Stable run id: `<source>-<YYYYMMDD>-<short random>`. */
  runId: string;
  /** Import source: 'cj-feed' | 'csv' | 'ebay-refresh' | ... */
  source: string;
  /** Source file name (e.g. 'DHGate-shopping-20261122.zip'). */
  fileName: string;
  startedAt: string;
  finishedAt: string | null;
  status: ImportRunStatus;
  totals: {
    total: number;
    accepted: number;
    rejected: number;
    skipped: number;
  };
  /** Per-row failures, in file order. */
  errors: ImportRowError[];
  /**
   * Deterministic key for the (source, file, file date) triple —
   * a second run with the same key is a re-import of the same
   * file, and must be detected before any row is written.
   */
  idempotencyKey: string;
}

/**
 * Deterministic idempotency key for one file: the same source +
 * file + file date always yields the same key.
 */
export function deriveIdempotencyKey(
  source: string,
  fileName: string,
  fileDate: string
): string {
  const date = fileDate.trim().slice(0, 10);
  return `${source.trim().toLowerCase()}:${fileName.trim()}:${date}`;
}

function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 8);
}

/** Start a new import run record. `now` is injectable for tests. */
export function createImportRun(
  source: string,
  fileName: string,
  fileDate: string,
  now: Date = new Date()
): ImportRunRecord {
  const startedAt = now.toISOString();
  const day = startedAt.slice(0, 10).replace(/-/g, '');
  return {
    runId: `${source.trim().toLowerCase()}-${day}-${randomSuffix()}`,
    source: source.trim(),
    fileName: fileName.trim(),
    startedAt,
    finishedAt: null,
    status: 'running',
    totals: { total: 0, accepted: 0, rejected: 0, skipped: 0 },
    errors: [],
    idempotencyKey: deriveIdempotencyKey(source, fileName, fileDate),
  };
}

export type ImportRowOutcome = 'accepted' | 'rejected' | 'skipped';

/**
 * Record one row's outcome, returning a new record (the input is
 * not mutated). A rejected row must carry a reason; a skipped row
 * may carry one.
 */
export function recordRowOutcome(
  run: ImportRunRecord,
  outcome: ImportRowOutcome,
  rowIndex: number,
  reason?: string,
  externalId?: string
): ImportRunRecord {
  const totals = { ...run.totals, total: run.totals.total + 1 };
  if (outcome === 'accepted') totals.accepted += 1;
  if (outcome === 'rejected') totals.rejected += 1;
  if (outcome === 'skipped') totals.skipped += 1;
  const errors =
    outcome === 'accepted'
      ? run.errors
      : [
          ...run.errors,
          {
            rowIndex,
            ...(externalId ? { externalId } : {}),
            reason: reason ?? `Row ${outcome} (no reason recorded)`,
          },
        ];
  return { ...run, totals, errors };
}

/** Finish a run record with its final status. `now` is injectable for tests. */
export function finalizeImportRun(
  run: ImportRunRecord,
  status: 'completed' | 'failed',
  now: Date = new Date()
): ImportRunRecord {
  return { ...run, status, finishedAt: now.toISOString() };
}
