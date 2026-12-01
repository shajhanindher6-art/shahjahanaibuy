# RLS zero-policy tables — classification (M-31, Cycle 2, 2026-11-23)

## Correction to the register

The remediation register lists **14** zero-policy tables for M-31.
A fresh parser over `supabase/migrations/*.sql` + `supabase/*.sql`
(`--` comments stripped, multi-line `CREATE POLICY … ON <table>`
matched) finds **10**. The 4 extras **do have policies** — the
register's parser missed them because their `CREATE POLICY`
statements put `ON <table>` on the next line:

| Table | Policies (file) |
|---|---|
| `agent_memory` | 4 owner-scoped policies, `20261110103000_027_agent_memory.sql` |
| `agent_rules` | 4 owner-scoped policies, same file |
| `external_search_cache` | 2 public policies (SELECT unexpired / INSERT array-only), `20261101120000_016_external_search_cache.sql` |
| `user_tech_budgets` | 1 owner policy, `20261109110000_019_option16.sql` |

No action for those four. The register's "prioritise
`merchant_offers`, `product_qa`" is also stale: `merchant_offers`
has 1 SELECT policy (from the unapplied CJ migration
`20261121_cj_affiliate_offers.sql` — live status unverified) and
`product_qa` has full CRUD policies (`028`). Neither is a
zero-policy table.

## The true 10

Verdict key: **(a)** intentionally server-only — RLS enabled +
zero policies is the intended deny-all posture, documented here
(the same pattern migration 035 documents in its own header);
**(b)** needs a least-privilege policy — owner-approved migration
required, none written here. Live DB state is **UNVERIFIED** from
here: whether each table exists live, and which migrations are
applied, is decided by the owner's fresh M-0 query.

| Table | RLS | Verdict | Evidence (all call sites server-side, service client) | Action |
|---|---|---|---|---|
| `affiliate_geo_clicks` | **NOT enabled** | (a) + enable RLS | Writes: `app/api/v1/affiliate/geo-click/route.ts:126`, `app/go/route.ts:80` (both `createSupabaseServiceClient`); read: `services/admin.ts:301` via admin route service client | Prepared migration **074** enables RLS (no policies = deny-all for anon/authenticated; service role bypasses) |
| `country_stores` | **NOT enabled** | (a) + enable RLS | **Zero code references** in `app/ lib/ services/ components/` — dead/legacy table; the live directory is the static registry in `lib/stores.ts` | Same prepared migration **074** |
| `api_key_usage` | enabled | (a) — already documented | `lib/api-quota.ts:286-325`, `services/owner.ts:190` (service client). Migration **035 is NEVER-APPLY** and its header already documents server-only intent ("No RLS policy grants anon/authenticated any access") | None — do not touch 035 |
| `app_waitlist` | enabled | (a) | `lib/app-waitlist.ts:74`, called only from `app/api/v1/mobile-app/waitlist/route.ts:53` with the service client | None (documented here) |
| `availability_history` | enabled | (a) | `app/api/v1/prices/refresh/route.ts:366-458` (service client), `services/alert-checker.ts:407` (refresh pipeline) | None (documented here) |
| `creator_reward_events` | enabled | (a) | `app/api/v1/creator-rewards/award/route.ts:94` (service client) | None (documented here) |
| `ebay_daily_usage` | enabled | (a) | `services/ebay-budget.ts` (DB counter, migration 041), called from `services/ebay-refresh.ts` and server admin/platform routes | None (documented here) |
| `guest_notification_queue` | enabled | (a) | `app/api/v1/prices/refresh/route.ts:524-572`, `services/guest-alerts.ts:354`, `services/admin-monitoring.ts:199-221` (all service client) | None (documented here) |
| `product_clip_embeddings` | enabled | (a) | `app/api/v1/visual-search/route.ts:256` (`service` client), `lib/workers/processors.ts:1183` (`getServiceClient()`) | None (documented here) |
| `product_embeddings` | enabled | (a) | `app/api/v1/admin/visual-search-backfill/route.ts:138,200` (service client) | None (documented here) |

No user-facing read was found against any of the 10 with an
anon/authenticated (session) client, so **no user-facing read
silently returns empty** because of these tables today. If a
future feature reads one of them from a browser/session client,
it must either move the read server-side or get an owner-approved
least-privilege SELECT policy first — do not add a permissive
policy as a drive-by.

## The two real holes

`affiliate_geo_clicks` and `country_stores` have RLS **disabled**:
with RLS off, PostgREST serves the table to anon/authenticated
without any policy check (subject to grants), so the click log
(product slug, retailer, target URL, country) and the directory
table are readable — and writable — by anyone with the anon key,
if the tables exist live. Enabling RLS with zero policies closes
this without touching any code path, because every code path uses
the service client, which bypasses RLS. Prepared migration:
`supabase/migrations/20261123120000_074_enable_rls_server_only_tables.sql`
(**DO NOT APPLY** — owner review + application only).

## Related observations (no new policy written)

- Five RLS-enabled tables have INSERT-only policies and no SELECT
  policy (`guest_email_alerts`, `guest_push_subscriptions`,
  `newsletter_subscribers`, `referral_clicks`, `referral_links`):
  reads deny-all by design — they are write-only ingestion
  tables whose reads go through the service client (e.g. the
  unsubscribe note in the guest-unsubscribe route header). No
  change; recorded so a future audit does not re-flag them as
  "missing SELECT".
- `admin_audit_logs` is **not** a zero-policy table, but its
  write side was the S5-H1 / H-4 finding. The fix is already
  written in migration **017** (Section 18, item 15 — append-only:
  admin-only INSERT, no UPDATE/DELETE policy, so RLS
  default-deny rejects tampering including by admins). What 017
  does **not** change is the SELECT policy: 010's own-row
  `read_admin_audit_logs` survives, so the admin UI
  (`app/api/v1/admin/audit-logs/route.ts`, session client) shows
  each admin only their own entries. Prepared migration **075**
  (`20261123120000_075_admin_audit_logs_admin_read.sql`,
  **DO NOT APPLY**) replaces it with an admin-only SELECT via
  `public.is_admin()`; it must only be applied after confirming
  017 is live (its `is_admin()` fix is the precondition — the
  file enforces this with a `pg_proc` check).
- Migrations **017** (catalog-write fix) and **047**
  (self-promotion fix: BEFORE UPDATE trigger + INSERT guard
  policy, `20261112180000_047_profiles_role_id_change_guard.sql`)
  are both **written, application status UNVERIFIED live**. No
  code change is needed for either; the owner applies each once
  in the SQL Editor after the fresh M-0 query and runs the
  verification query in the file. No new migration file was
  written for 017/047 — the fix files already exist.
