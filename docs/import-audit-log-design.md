# Import audit-log design (Phase 2)

**Status:** DESIGN ONLY — DO NOT APPLY. The SQL below is a proposed
migration. It is not a file in `supabase/migrations/` and must not
be applied until the owner approves it (and the 035–058 backlog
clears, in numeric order, after a fresh M-0 + pg_dump).

**Why:** today no import leaves a durable record. The CJ importer
(`scripts/import-cj-feed.ts`) and the CSV loader report per-run
stats to the console only: which file was processed, how many rows
were accepted / rejected / skipped, which rows failed and why, and
whether the same file was already imported are all lost when the
process exits. A failed or partial import cannot be audited, and a
re-run of the same file is indistinguishable from a first run.

**Pure record layer (built in Phase 2):** `lib/import-audit.ts` —
`createImportRun`, `recordRowOutcome`, `finalizeImportRun`,
`deriveIdempotencyKey`. No DB, no network, fully tested. The table
below is where those records land when the migration exists.

## Proposed table

```sql
-- DO NOT APPLY YET — design only (Phase 2).
-- Numbering is for the owner: the next free migration number
-- after the 035–058 backlog clears, in numeric order.
CREATE TABLE IF NOT EXISTS public.import_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id text NOT NULL UNIQUE,
  source text NOT NULL,              -- 'cj-feed' | 'csv' | 'ebay-refresh' | ...
  file_name text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'completed', 'failed')),
  total_rows integer NOT NULL DEFAULT 0,
  accepted_rows integer NOT NULL DEFAULT 0,
  rejected_rows integer NOT NULL DEFAULT 0,
  skipped_rows integer NOT NULL DEFAULT 0,
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.import_row_errors (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id text NOT NULL REFERENCES public.import_runs (run_id) ON DELETE CASCADE,
  row_index integer NOT NULL,
  external_id text,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS import_row_errors_run_idx
  ON public.import_row_errors (run_id);
```

## How the importer wires it (when the migration exists)

1. Before reading the file, derive the idempotency key
   (`deriveIdempotencyKey(source, fileName, fileDate)`) and check
   `import_runs` for it. A match means the same file was already
   imported — stop before any row is written, and report the
   earlier run id.
2. `createImportRun` → insert one `import_runs` row (status
   'running').
3. Per row, `recordRowOutcome` → increment the counters; rejected
   and skipped rows insert one `import_row_errors` row each.
   (For a 1M-row feed, cap the per-row table: keep the first 1,000
   errors per run and count the rest in the totals — the exact cap
   is the owner's call at apply time.)
4. At the end, `finalizeImportRun` → set status + `finished_at`.

## What this does NOT do

- It does not change what the importer accepts or rejects — the
  transform rules are untouched.
- It does not make an import idempotent by itself — the
  idempotency *check* (step 1) is the gate; the key alone only
  makes a re-run detectable.
- It does not store feed contents — only counts, reasons, and
  the row indices that failed.
