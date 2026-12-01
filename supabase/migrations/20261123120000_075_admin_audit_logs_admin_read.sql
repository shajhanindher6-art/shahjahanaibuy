-- 075 — Admin-only read for admin_audit_logs (H-4 residual, S5-H1).
--
-- DO NOT APPLY — prepared for owner review (Cycle 2, 2026-11-23).
-- This file is NOT applied to any database by the agent. The owner
-- reviews it, confirms migration 017 is applied live (see
-- precondition below), and applies it once in the Supabase SQL
-- Editor if they agree.
--
-- WHAT WAS WRONG (S5-H1, residual after 017):
--   Migration 017 already fixed the WRITE side (Section 18, item
--   15 — append-only: admin-only INSERT via public.is_admin(), NO
--   UPDATE or DELETE policy, so RLS default-deny rejects tampering
--   including by admins). But 017 deliberately did NOT touch the
--   SELECT policy, so 010's own-row `read_admin_audit_logs`
--   (`USING (admin_id = auth.uid())`) survives: the admin UI
--   (app/api/v1/admin/audit-logs/route.ts) reads with the SESSION
--   client, so each admin sees ONLY their own entries — and an
--   `adminId` filter for another admin silently returns empty.
--   An audit log no admin can fully review cannot serve as
--   evidence. This file replaces the own-row SELECT with an
--   admin-only SELECT. It does NOT touch 017's append-only INSERT
--   policy and creates NO update/delete policy.
--
-- PRECONDITION — 017 MUST BE APPLIED FIRST:
--   The new policy calls public.is_admin(), whose FIXED version
--   (join profiles.role_id -> roles.name) ships in 017. The
--   original is_admin() read a nonexistent profiles.role column
--   and errored on every call — under it, this policy would deny
--   every read. The DO block below aborts the whole file if
--   is_admin() does not exist; the owner must still confirm 017
--   is the applied version (fresh M-0 query + 017's own
--   verification SELECT) before applying this file.
--
-- WHY THIS IS SAFE:
--   Writes are untouched (service-role recordAdminAction bypasses
--   RLS; admin API inserts go through 017's admin-only INSERT).
--   Reads via the session client become admin-wide instead of
--   own-row; non-admins still read nothing (is_admin() is false
--   for them, and the policy is the only SELECT policy). The admin
--   UI's assertAdminServiceAccess check is unchanged.
--
-- HOW TO APPLY (owner step):
--   1. Confirm 017 is applied live (fresh M-0 query + 017's
--      verification SELECT shows the new admin-only policies).
--   2. Supabase dashboard -> SQL Editor -> paste this whole file.
--   3. Select ALL (Ctrl+A) -> Run. If the DO block raises, STOP:
--      017 is not applied — do not proceed.
--   4. The final SELECT must list exactly one SELECT policy for
--      admin_audit_logs (read_admin_audit_logs, admin-only) and
--      the append-only INSERT policy from 017.
--   5. Run `NOTIFY pgrst, 'reload schema';` (included at the end).

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE proname = 'is_admin'
      AND pronamespace = 'public'::regnamespace
  ) THEN
    RAISE EXCEPTION '075 precondition failed: public.is_admin() does not exist — apply migration 017 first';
  END IF;
END $$;

DROP POLICY IF EXISTS "read_admin_audit_logs" ON admin_audit_logs;
CREATE POLICY "read_admin_audit_logs" ON admin_audit_logs FOR SELECT
  TO authenticated
  USING (public.is_admin());

-- Reload the PostgREST schema cache so the change applies immediately.
NOTIFY pgrst, 'reload schema';

-- VERIFICATION (last statement: this is what the editor shows).
-- Expect: one SELECT row (read_admin_audit_logs) + one INSERT row
-- (insert_admin_audit_logs, admin-only, from 017) and NO UPDATE /
-- NO DELETE rows for this table.
SELECT schemaname, tablename, policyname, cmd, roles, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename = 'admin_audit_logs'
ORDER BY cmd, policyname;
