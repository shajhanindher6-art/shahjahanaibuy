-- 076 — Price refresh runs: resumable cursor (Cycle 4, M-88).
--
-- DO NOT APPLY YET: this migration is written but intentionally NOT
-- applied. It adds ONE column to the price_refresh_runs table
-- created by migration 040 — so it applies only AFTER 040, in the
-- same owner step (run once in the Supabase dashboard SQL editor).
-- Until both apply, refresh runs proceed unguarded and unrecorded
-- (a warning is logged, never a 500), and the chunked-run cursor
-- is simply not stored — the waves still run, only the resume
-- pointer is missing.
--
--   * `cursor` (jsonb, NULL default): the resumable cursor for a
--     wave-scoped (chunked) refresh call —
--     { completedWaves: ['a', 'b'], nextWave: 'c',
--       updatedAt: '<iso>' }. Written by
--     updateRefreshRunCursor() (services/refresh-run.ts) after
--     each wave of POST /api/v1/prices/refresh when ?waves= is
--     used. NULL for a full-chain run (no chunking) or when the
--     run row predates this migration. No rows are backfilled:
--     a past run has no meaningful resume point.
--   * No RLS change: the table's existing policies apply — the
--     cursor is public operational metadata (wave letters +
--     timestamps, no user data, no prices), same as `steps`.
--   * No data is invented: a NULL cursor means "no chunked
--     progress recorded", never "all waves done".

ALTER TABLE public.price_refresh_runs
ADD COLUMN IF NOT EXISTS cursor jsonb NULL DEFAULT NULL;

-- Verify (the SQL editor shows only this last result):
SELECT column_name, data_type
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'price_refresh_runs'
  AND column_name = 'cursor';
