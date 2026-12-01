-- 074 — Enable RLS on the two server-only tables that have none (M-31).
--
-- DO NOT APPLY — prepared for owner review (Cycle 2, 2026-11-23).
-- This file is NOT applied to any database by the agent. The owner
-- reviews it, confirms the tables exist live (fresh M-0 query),
-- and applies it once in the Supabase SQL Editor if they agree.
--
-- WHAT WAS WRONG (M-31):
--   `affiliate_geo_clicks` (supabase/add-affiliate-geo-clicks.sql)
--   and `country_stores` (supabase/add-country-stores-directory.sql)
--   were created WITHOUT `ENABLE ROW LEVEL SECURITY`, and neither
--   has any policy. With RLS off, PostgREST serves the table to
--   anon/authenticated without any policy check, so the click log
--   (product slug, retailer, target URL, country) and the directory
--   table are readable — and writable — by anyone holding the anon
--   key, if the tables exist live. The other eight zero-policy
--   tables already have RLS enabled, so they deny-all by design;
--   these two are the only ones missing the switch itself.
--
-- WHY THIS IS SAFE:
--   Every code path that touches either table uses the service-role
--   client, which bypasses RLS: geo-click beacon
--   (app/api/v1/affiliate/geo-click/route.ts), /go
--   (app/go/route.ts), admin click analytics (services/admin.ts).
--   `country_stores` has zero code references at all (the live
--   directory is the static registry in lib/stores.ts). Enabling
--   RLS with zero policies therefore changes nothing for the app
--   and closes the anon/authenticated hole. No policy is created
--   on purpose: these tables are server-only by design (see
--   supabase/RLS_ZERO_POLICY_CLASSIFICATION.md).
--
-- IDEMPOTENT + TABLE-MISSING-SAFE: each ALTER runs only if the
-- table exists (the two tables come from unnumbered helper files
-- that may never have been applied live). Re-running is a no-op.
--
-- HOW TO APPLY (owner step):
--   1. Supabase dashboard -> SQL Editor -> paste this whole file.
--   2. Select ALL (Ctrl+A) -> Run.
--   3. The final SELECT must list both tables with
--      rowsecurity = true. If a table is missing from the result,
--      it does not exist live — nothing to fix for that table.
--   4. Run `NOTIFY pgrst, 'reload schema';` (included at the end).

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'affiliate_geo_clicks'
  ) THEN
    ALTER TABLE public.affiliate_geo_clicks ENABLE ROW LEVEL SECURITY;
  ELSE
    RAISE NOTICE '074: affiliate_geo_clicks does not exist live — skipped';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'country_stores'
  ) THEN
    ALTER TABLE public.country_stores ENABLE ROW LEVEL SECURITY;
  ELSE
    RAISE NOTICE '074: country_stores does not exist live — skipped';
  END IF;
END $$;

-- Reload the PostgREST schema cache so the change applies immediately.
NOTIFY pgrst, 'reload schema';

-- VERIFICATION (last statement: this is what the editor shows).
-- Expect one row per table that exists live, both with
-- rowsecurity = true and zero policies in pg_policies.
SELECT schemaname, tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN ('affiliate_geo_clicks', 'country_stores')
ORDER BY tablename;
