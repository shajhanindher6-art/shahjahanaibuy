-- 077 — Restore the merchant_products.product_id foreign key (NOT VALID → VALIDATE)
--
-- ════════════════════════════════════════════════════════════════════════════
-- DO NOT APPLY — DRAFT ONLY. NEVER APPLIED TO ANY DATABASE.
-- ════════════════════════════════════════════════════════════════════════════
-- This file is a DRAFT prepared on the local-only branch
-- `overnight-repair-2026-11-23` (2026-11-24, Stream B of the Production
-- Repair & Execution mission). It has NEVER been run against any
-- database — not production, not staging, not a scratch project — and
-- it must NOT be applied until every precondition below is met and
-- the owner has given the approvals named below, one by one.
-- Applying it early FAILS (by design): the live table still holds
-- 20 orphan rows whose product_id matches no products.id, and a
-- validating ADD CONSTRAINT errors on them. That failure is the
-- safety net working, not a migration-system failure.
--
-- WHAT WAS WRONG
--   Migration 005
--   (supabase/migrations/20260710074340_005_merchant_commerce_tables.sql:120)
--   defines, inside CREATE TABLE merchant_products:
--       product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE
--   Live (owner's Q7 query, 2026-11-24) the merchant_products table has
--   only TWO foreign keys — currency_id → currencies.id and
--   merchant_id → merchants.id. The product_id FK is ABSENT live.
--   The absence is systemic, not isolated: N2 shows only 3 products-FKs
--   live (community_deals, pools, smart_pools — all ON DELETE SET NULL)
--   against 44 repo-defined products-FKs. The missing FK is the
--   enabling condition for the 20 orphan rows (Q2): with it present,
--   a dangling insert fails with 23503 and a product hard-delete
--   cascade-deletes its listings. See
--   ~/workspace/SMARTBUY_AI_ORPHAN_ROOT_CAUSE_INVESTIGATION_2026-11-24.md
--   (§3, §9 step 6) and
--   ~/workspace/SMARTBUY_AI_MERCHANT_N1_N2_Q7_RECONCILIATION_2026-11-24.md.
--
-- PRECONDITIONS — ALL must hold before this file is applied (owner step,
-- run once in the Supabase dashboard SQL editor, from a computer):
--   1. Backup proof (G1) exists: a dated pg_dump + the FIRST restore
--      test into a throwaway target, with the recovery time recorded.
--      No backup exists today; no restore has ever been tested.
--      Approval A-D1 (backup path + restore test).
--   2. The orphan query returns 0 rows (see the verification queries
--      at the bottom of this file). The 20 orphan rows must first be
--      resolved via the forensic remediation sequence — evidence
--      export, single-snapshot identification, quarantine (reversible),
--      re-link only with live-observed URL+SKU+price, then delete of
--      the unrecoverable remainder. Approvals A-D2 (disposition),
--      A-D3 (quarantine), A-D4 (deletion), A-D5 (per re-link batch).
--   3. The other 005 constraints on merchant_products are confirmed
--      present live (Q7: PRIMARY KEY, UNIQUE (merchant_id,
--      product_id), merchant_id FK, currency_id FK).
--   4. Live nullability of merchant_products.product_id is checked
--      first (S6b): the repo defines it NOT NULL. If it is nullable
--      live, record that and do NOT silently re-add NOT NULL here —
--      that is a separate decision.
--
-- APPROVALS REQUIRED (each separate; a blanket approval covers none):
--   A-D6 — add this FK.  A-D7 — KEEP ON DELETE CASCADE (see below).
--
-- ON DELETE POLICY: KEEP CASCADE. Do NOT change this to RESTRICT.
--   RESTRICT would break the intake rollback cleanup, which hard-deletes
--   the just-inserted product row on merchant-insert failure and on
--   publish failure (app/api/v1/admin/intake/route.ts:792 and :845),
--   leaving half-published products that block re-approval via the
--   slug UNIQUE violation. CASCADE did not cause the orphans — they
--   exist because the FK is absent. The real soft-delete gap
--   (deleteAdminProduct sets only products.deleted_at) needs a
--   service-layer cascade, not a different ON DELETE policy.
--
-- PLACEMENT (see the stream report
-- ~/workspace/SMARTBUY_AI_PHASE1_STREAM_B_FK_MIGRATION_2026-11-24.md):
--   Number 077 — the next number after the latest on disk (076).
--   The gaps 024, 025, 046, 064 were NOT reused: a gap number would
--   sort this file EARLIER in the chain (e.g. 046 would sort between
--   045 and 047, i.e. Phase 1 security) and Supabase applies
--   migrations in lexicographic filename order, so the FK would be
--   applied before the orphan resolution it depends on. Timestamp
--   20261124120000 follows the 074–076 batch convention (same 120000
--   midday stamp, new date 2026-11-24).
--   Apply order: AFTER orphan resolution (orphan query = 0) and
--   AFTER the Phase 6 integrity step (051 → 062, whose own orphan
--   check must also pass); BEFORE the final RLS step
--   (supabase/fix-public-catalog-rls.sql, which is always LAST).
--   No dependency on 040/052 (price_refresh_runs) either way — this
--   file touches only merchant_products. It is NOT part of the
--   035–058 backlog order and does NOT depend on 035 (NEVER),
--   044 (skip — effect live), or 053 (dead).
--
-- IDEMPOTENCY: the ADD is guarded by a pg_constraint check, so
-- re-running this file after a successful apply is a no-op for the
-- ADD step. The VALIDATE step is safe to re-run once validated
-- (it is a no-op on an already-validated constraint).
--
-- ROLLBACK (commented, NOT EXECUTED — see the bottom of this file):
--   DROP CONSTRAINT merchant_products_product_id_fkey — drops only
--   the added constraint and touches no rows. Ultimate rollback:
--   restore from the step-1 pg_dump.

-- ============================================================================
-- STEP 1 — Add the FK as NOT VALID (guarded: only if it is missing)
-- ============================================================================
-- NOT VALID means: the constraint is enforced for NEW rows from this
-- moment on (dangling inserts fail with 23503 immediately), but
-- existing rows are NOT checked yet — so this step succeeds even
-- while orphan rows still exist. That is deliberate: it stops the
-- bleeding without failing the migration. It does NOT make the
-- table clean; only Step 2 does that.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'merchant_products_product_id_fkey'
       AND conrelid = 'public.merchant_products'::regclass
       AND contype = 'f'
  ) THEN
    ALTER TABLE public.merchant_products
      ADD CONSTRAINT merchant_products_product_id_fkey
      FOREIGN KEY (product_id)
      REFERENCES public.products (id)
      ON DELETE CASCADE
      NOT VALID;
    RAISE NOTICE '077: merchant_products_product_id_fkey added as NOT VALID.';
  ELSE
    RAISE NOTICE '077: merchant_products_product_id_fkey already exists — ADD skipped.';
  END IF;
END
$$;

-- Confirm Step 1 (run and read the output; do not proceed on assumption):
--   SELECT conname, convalidated, pg_get_constraintdef(oid)
--     FROM pg_constraint
--    WHERE conname = 'merchant_products_product_id_fkey'
--      AND conrelid = 'public.merchant_products'::regclass;
-- Expected after Step 1: one row, convalidated = false,
-- definition ending in "ON DELETE CASCADE NOT VALID".

-- ============================================================================
-- STEP 2 — VALIDATE the constraint (SEPARATE step, gated on 0 orphans)
-- ============================================================================
-- RUN THIS STEP ONLY ONCE THE ORPHAN QUERY RETURNS 0 ROWS.
--   SELECT COUNT(*) FROM public.merchant_products mp
--    LEFT JOIN public.products p ON p.id = mp.product_id
--    WHERE p.id IS NULL;   -- must be 0
-- If VALIDATE fails, it names the offending rows. That is the safety
-- net working: resolve those rows (do not force past it, do not drop
-- the constraint to "fix" the failure, and never delete rows by
-- merchant, slug, or price — scope any delete by listing id from a
-- single-snapshot orphan query, after the evidence export).
-- VALIDATE scans the whole table once; on a 40-row table it is
-- instantaneous. It takes a SHARE UPDATE EXCLUSIVE lock, which
-- blocks DDL but not reads/writes.
ALTER TABLE public.merchant_products
  VALIDATE CONSTRAINT merchant_products_product_id_fkey;

-- Confirm Step 2 (run and read the output):
--   SELECT conname, convalidated, pg_get_constraintdef(oid)
--     FROM pg_constraint
--    WHERE conname = 'merchant_products_product_id_fkey'
--      AND conrelid = 'public.merchant_products'::regclass;
-- Expected after Step 2: one row, convalidated = true, definition
-- ending in "ON DELETE CASCADE" with no NOT VALID.

-- ============================================================================
-- VERIFICATION QUERIES (SELECT-only — run after Steps 1–2, record results)
-- ============================================================================
-- V1 — Orphan count must be 0 (the precondition for Step 2, re-checked):
--   SELECT COUNT(*) AS orphan_rows
--     FROM public.merchant_products mp
--     LEFT JOIN public.products p ON p.id = mp.product_id
--     WHERE p.id IS NULL;
--
-- V2 — FK present and validated:
--   SELECT conname, contype, convalidated,
--          pg_get_constraintdef(oid) AS definition
--     FROM pg_constraint
--    WHERE conrelid = 'public.merchant_products'::regclass
--      AND contype = 'f'
--    ORDER BY conname;
--   Expected: 3 rows — currency_id, merchant_id, and
--   merchant_products_product_id_fkey (convalidated = true).
--
-- V3 — Negative test (proves enforcement; run in a scratch check, never
--   as part of the apply): inserting a row with a bogus product_id
--   must fail with 23503 (foreign_key_violation). Do NOT run this
--   against production data; it is a behaviour proof for staging.
--
-- V4 — Coverage sanity (admin metric moves in the honest direction):
--   SELECT COUNT(*) AS total_merchant_products
--     FROM public.merchant_products;
--   Expected: 20 (after the orphan deletion), not 40.

-- ============================================================================
-- ROLLBACK — COMMENTED, NOT EXECUTED
-- ============================================================================
-- To remove ONLY this constraint (touches no rows):
--   ALTER TABLE public.merchant_products
--     DROP CONSTRAINT IF EXISTS merchant_products_product_id_fkey;
-- Ultimate rollback: restore from the step-1 pg_dump (see header).
-- Never "roll back" by deleting merchant_products rows: the rows are
-- data, the constraint is schema — the two rollbacks are different.
