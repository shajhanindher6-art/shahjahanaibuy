# Incident Response — SmartBuy AI

**Date:** 23 November 2026 (overnight repair mission, Cycle 6 — finding M-72)
**Status:** DRAFT FOR OWNER REVIEW — not yet adopted. Nothing in this document
is an operating procedure until the owner reviews it and confirms the contacts,
the severity targets, and the backup decision in §6. It promises no response
time the owner has not agreed to.
**Related docs:** `docs/uptime.md` (monitoring + incident records),
`docs/migration-rollback-notes.md` (migration recovery),
`docs/migration-runbook.md` (migration application),
`docs/security-audit-report.md` (12 Nov 2026 — STALE, see its notice header),
`docs/deceptive-advertising-policy.md` (draft; misleading-deal takedown).

## 0. Who this is for

SmartBuy AI is a single-owner operation. There is no on-call rotation, no
security team, and no pager service. The "responder" in every playbook below
is the owner, Shah Jahan Indher, unless the owner names someone else in
writing. Any step that says "owner" means it cannot be done by anyone else
without the owner's explicit go-ahead for that step.

**Who is paged:** the owner, by email from UptimeRobot (external monitor,
owner-side — see `docs/uptime.md` §"Owner step 2") and by the in-app incident
record on `/status`. There is no SMS/pager integration. If UptimeRobot is not
set up, there is no automatic page at all — the owner discovering an outage
from a visitor report is the fallback, and that gap is recorded here honestly.

## 1. Severity levels

| Severity | Meaning | Response target* |
|---|---|---|
| SEV-1 | Site down; data breach or suspected breach; service-role key or admin account compromised; live catalog poisoned (false prices/deals shown to shoppers); personal data exposed | Owner paged immediately; contain within the same day |
| SEV-2 | Degraded service (a core flow broken: search, product pages, price refresh, checkout links); wrong prices/deals live but limited in scope; a dependency outage affecting shoppers | Same-day triage; contain within 24 hours |
| SEV-3 | One non-core feature broken (e.g. alerts, a single admin tool); no shopper-facing wrong data | Next working day |
| SEV-4 | Minor / cosmetic; no shopper impact | Fix in the normal work queue |

\* Targets, not guarantees. A single operator cannot promise a clock time.
Nothing here is an SLA to shoppers.

## 2. Detection — how an incident is found

1. **UptimeRobot** (external, owner-side): emails the owner when the site
   goes down. Pointed at `GET /api/v1/health` (see `docs/uptime.md`).
2. **In-app check runner:** `POST /api/v1/monitoring/uptime/check` (every
   5 minutes, cron-job.org). Two CONSECUTIVE failed checks for the same
   target auto-open an incident (`uptime_incidents`, status
   `investigating`, title `Uptime check failing: <target>`) — a single
   failure never auto-opens one. The open incident shows on `/status`
   immediately (Cycle 4, M-116; migration 032).
3. **Human report:** a shopper, merchant, or the owner notices something
   wrong (wrong price, misleading deal, suspicious admin activity) and
   reports it via `/contact` (email to `support@smartbuy.ai` — no ticket
   system; whether that mailbox is monitored is UNVERIFIED, so a report
   sent there is not confirmed received until the owner confirms it).
4. **Admin tools:** the fact-check queue (`/admin/fact-check`), the audit
   log, and `/status` show the current state; check them before acting.

**First step in every incident:** record it. Insert a row in
`public.uptime_incidents` (see `docs/uptime.md` §"Recording an incident")
or, if the database itself is the problem, write the time, symptom, and
first actions in a note the owner will see. An incident with no record is
an incident that cannot be reviewed later.

## 3. General containment (all incidents)

1. Stop the bleeding before diagnosing: disable the cron job(s) that could
   keep writing bad data (cron-job.org — the 6-hour price-refresh job and
   the 5-minute uptime-check job are separate jobs; disable only the one
   feeding the incident).
2. Preserve evidence: do NOT delete rows, logs, or files to "clean up".
   Screenshot `/status` and the affected pages; copy the relevant audit-log
   rows and error-log rows first.
3. Tell shoppers the truth on `/status`: open/update the incident record
   with what is known, what is unknown, and what is being done. Never
   claim a fix before it is verified.
4. No bulk delete, no migration apply, no secret rotation, and no deploy
   happens on the authority of this document alone — each of those is an
   owner decision at the time (see §7).

## 4. Playbooks

### 4.1 Compromised admin key / admin account / service-role key (SEV-1)

The service-role key bypasses all RLS; compromise of it bypasses every
database control at once (`lib/supabase/service.ts`). An admin account
compromise can grant itself wider access (see migration 047's INSERT guard
— file only, NOT applied live, so the live guard state must be checked,
not assumed).

1. **Contain:** owner rotates the affected key in the Supabase dashboard
   (service-role key) or resets the admin account password and revokes its
   sessions in Supabase Auth settings. Update the new key in Vercel env
   vars and redeploy so the app picks it up. Until the redeploy lands, the
   old key is still the live one — treat the window as still exposed.
2. **Scope:** review the audit log (`audit_logs`, written by
   `recordAdminAction`) for actions by the compromised account/key since
   the earliest suspected time; check `profiles` for rows whose `role_id`
   changed to admin, and `pg_policies` for unexpected policy changes.
   Check whether any new admin or service-key usage appears in Supabase
   dashboard logs.
3. **Recover:** re-issue any rotated secret everywhere it is used (Vercel
   only — never commit a secret to the repo). Re-verify an admin login and
   one guarded admin page.
4. **Do not:** reuse the old key "temporarily", or edit audit-log rows —
   the audit log is append-only by design (migration 017 file fix; live
   application unverified — say so in the post-incident review if the
   check shows it is still editable).

### 4.2 Poisoned catalog — false prices, fake deals, misleading listings (SEV-1/2)

1. **Contain:** disable the price-refresh cron job so no further bad data
   is written. Take down every affected deal the same day through the
   fact-check flow (`/admin/fact-check` → Take down; the API route
   deactivates the deal itself — `app/api/v1/fact-check/[id]/route.ts`).
   Unpublish (do not delete) affected products so they stop being shown
   while evidence is kept.
2. **Scope:** identify the source — a bad merchant feed, a bad intake row,
   a bad manual entry, or a compromised admin action. Check
   `price_history` for the affected products: a suspicious change is
   flagged by the detector (`suspicious_change`), but the flag is a
   signal, not proof — confirm against the merchant's live listing.
3. **Recover:** re-run a fresh fact-check on each affected deal/product
   with real observed prices; nothing is re-listed until it passes.
   Apply the deceptive-advertising policy (`docs/deceptive-advertising-policy.md`,
   draft) to decide what counts as misleading and how appeals are handled.
4. **Do not:** bulk-delete `price_history` or product rows to "fix" the
   catalog — that destroys the evidence and needs a separate owner
   decision.

### 4.3 Database incident — data loss, corruption, or the database unreachable (SEV-1)

1. **Contain:** disable the refresh cron and any job that writes to the
   database. Do not run migrations, do not re-run a half-applied
   migration, and do not hand-edit rows to "repair" them. Read
   `docs/migration-rollback-notes.md` first: the chain's mitigation is
   guarded re-runs, and a mid-file failure leaves a half-applied
   migration that is fixed by re-running the file, never by a hand-edited
   partial revert.
2. **Assess:** confirm from the Supabase dashboard whether the project is
   up, whether the data is intact, and what the last known-good state was.
3. **Restore — honest position (evidence only, no claim):**
   - The free tier has **no automated backups**. The only recovery path
     today is a manual `pg_dump` taken by the owner (see
     `docs/security-audit-report.md` §1.3).
   - **No restore has ever been demonstrated.** A restore is UNTESTED:
     this document does NOT claim backups exist, and does NOT claim a
     restore works. Any claim that restoration works requires a
     demonstrated restore test first, and no such test can be run from
     this repo.
   - The owner decision is still open: Supabase Pro ($25/mo, with
     point-in-time recovery) vs manual/CI `pg_dump`. Until the owner
     decides and a restore test passes, the correct statement to shoppers
     and to the owner is: "recovery from backup is not proven".
4. **Recover:** only after the owner decides the restore path, restore to
   a staging project first if one exists, verify row counts and a sample
   of products/prices, then promote. Record every step.

### 4.4 Secret leaked (in code, logs, or chat) (SEV-1/2)

1. **Contain:** revoke/rotate the leaked secret at its provider
   (Supabase, Stripe, Resend, etc.), update Vercel env vars, redeploy.
   A leaked secret is treated as compromised even if no misuse is seen.
2. **Scope:** check provider logs for use of the old secret after the
   leak time. Search the repo for the secret value (and never paste the
   value into a report, log, or chat message).
3. **Recover:** note that GitHub secret scanning / Dependabot alerts are
   OFF in repo settings (owner-only to enable); removing a secret from
   git history requires a history rewrite, which is an owner decision —
   rotation alone does not erase the leaked copy from history.

### 4.5 Dependency outage (auth, Stripe, AI provider, email) (SEV-2)

1. The shallow health endpoint (`GET /api/v1/health`) reports dependency
   failures in its body, never as a 503 — check it before declaring the
   site down. The deep check (`GET /api/v1/admin/health`) is admin-only.
2. Contain by degrading gracefully (the affected feature shows its honest
   empty/error state; the rest of the site keeps working). Do not retry
   floods against a failing provider.
3. Recovery is the provider's; record the outage window and any missed
   refreshes/alerts, and re-run the missed refresh once, not repeatedly.

## 5. Communication template

Update the `/status` incident record first (it is the public source of
truth), then the owner decides whether a wider notice is needed. Copy and
fill in — never publish a time or a cause that has not been verified.

> **Incident:** [one-line symptom, e.g. "Product prices may be wrong"]
> **Started:** [date/time, PKT] — **Status:** Investigating / Identified /
> Contained / Resolved
> **What we know:** [verified facts only]
> **What we don't know yet:** [open questions — say so plainly]
> **What we're doing:** [current containment step]
> **What you should do:** [e.g. "Do not rely on prices shown until this
> incident is marked Resolved" — only when that is true]
> **Next update:** [time, or "when we know more" — never a time that
> cannot be kept]

Do not announce "resolved" until the fix is verified on the live site and
the incident row is set to `resolved` (only `resolved` removes it from the
open list — see `docs/uptime.md`).

## 6. Backup / restore / rollback readiness (evidence only)

This section states what is proven and what is not. It is not a claim of
readiness.

| Item | State (23 Nov 2026) |
|---|---|
| Automated backups (Supabase free tier) | NONE — free tier has no automated backups |
| Manual `pg_dump` backup | Only path available; no record of one being taken on a schedule |
| Restore test | NEVER DEMONSTRATED — restore is untested; do not claim it works |
| Point-in-time recovery | Requires Supabase Pro ($25/mo) — owner decision still open |
| Migration rollback scripts | NONE — no migration has a `DOWN` script; recovery is guarded re-run (see `docs/migration-rollback-notes.md`) |
| Rollback of a deploy | Vercel redeploy of the previous deployment (owner/Vercel dashboard) |
| Uptime incident records | Built (`uptime_incidents`, migration 032) — auto-open on 2 consecutive failures; human recording documented in `docs/uptime.md` |

## 7. What this document does NOT authorise

- Applying any migration, re-applying a migration, or running any SQL
  against the live database.
- Rotating any live secret, changing any Vercel env var, or deploying.
- Deleting data in bulk, or editing/deleting audit-log rows.
- Promising shoppers a response time, a refund, or a fix date.
- Any step the owner has not approved for that incident.

Each of those needs the owner's explicit go-ahead at the time. This
document is a procedure to follow, not a permission to act.

## 8. Post-incident review

Within one week of resolution, the owner (or whoever responded) writes a
short review and appends it to this file's log (§9) or the audit log:

1. **Timeline:** when detected, when contained, when resolved (PKT).
2. **Root cause:** what actually failed, with evidence — not a guess.
3. **What worked / what didn't:** which playbook step helped, which
   step was missing or wrong.
4. **Action items:** each with an owner and a date; a doc fix counts
   (update the playbook that was wrong).
5. **Data impact:** which shoppers/products were affected, and what was
   corrected.

## 9. Incident log

_No incidents recorded under this procedure yet. Add entries here as they
happen — date, severity, one-line summary, link to the post-incident
review. Do not back-fill incidents from memory; only record what was
actually handled under this procedure._
