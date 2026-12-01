# Authority & Owner Approval Policy v1.1 — SmartBuy AI

**Date:** 25 November 2026
**Status:** **DRAFT FOR OWNER REVIEW — v1.1. PROPOSED, NOT ADOPTED.** Nothing in this
document authorises any action, creates any role, or grants any permission
until the owner reviews and adopts it. It is a proposal written in a
read-only documentation mission; it changes no code, no setting, no secret,
and no data. v1.0 received a FAIL security review (Task 2, 25 Nov 2026);
v1.1 addresses all 21 findings AP-01–AP-21 (see §11).
**Author:** Muse (read-only policy-drafting mission, 25 Nov 2026;
revision mission v1.1, 25 Nov 2026)
**Owner:** Shah Jahan Indher (publisher of SmartBuy AI)
**Live site:** https://shahjahanaibuy-b1zp.vercel.app/
**Repo:** https://github.com/shajhanindher6-art/shahjahanaibuy
(branch `overnight-repair-2026-11-23`, local HEAD `35128f8`, remote HEAD
`aa501900` — 25 local commits ahead, unpushed, at the time of writing)
**Related docs:** Survival System Task 1 audit (chat report, 25 Nov 2026 —
62 findings, verdict NOT READY); `docs/incident-response.md` (draft,
unadopted); `docs/migration-rollback-notes.md`; `docs/uptime.md`;
`docs/product-verification-policy.md`; `docs/deceptive-advertising-policy.md`
(draft); `~/workspace/AUTHENTICATION_PRODUCTION_AUDIT_REPORT.md` (§15–16);
`~/workspace/PHASE_A_PRODUCTION_SAFETY_REPORT.md`;
`~/workspace/SMARTBUY_AI_BACKUP_RESTORE_OWNER_GUIDE_G1_V3_1_2026-11-24.md`;
`~/workspace/AUTHORITY_POLICY_SECURITY_REVIEW_2026-11-25.md` (Task 2
review of v1.0, verdict FAIL, 21 findings AP-01–AP-21).

## 0. Purpose and scope

SmartBuy AI is a **single-owner operation**. There is no on-call rotation, no
security team, no pager service, and no second operator. Every consequential
action on the live system therefore depends on one person — the owner — and on
clear rules about what anyone else (an AI agent, an automation, or a human
helper) may and may not do, including when the owner cannot be reached.

This policy is the single place where those rules live. Before it, authority
was scattered: a per-push rule in chat, "owner approval required" notes in
`docs/migration-rollback-notes.md` and `docs/price-history-retention.md`, a
§7 "does NOT authorise" list in the incident-response draft, and the
Survival Task 1 authority evaluation (§7), which found that the owner role
is **procedural only** (no code-level owner role distinct from admin), the
Survival Controller role **does not exist**, and AI agents have **no machine
identity or scoped tokens**. This policy consolidates those fragments, names
the gaps honestly, and defines the roles, states, and procedures that close
them — as proposals for the owner to adopt, amend, or reject.

**Scope.** This policy governs every actor that can touch the SmartBuy AI
system: the owner, any admin user, the Survival Controller (once created),
the AI development agent (Muse), automation systems (cron-job.org,
UptimeRobot, GitHub Actions, Vercel, Supabase Edge Functions), and any human
developer/helper the owner names. It covers code, database, secrets,
deployments, communications, affiliate programs, spending, data, monitoring,
and this policy itself.

**What this policy is not.** It is not a runbook (see
`docs/migration-runbook.md`, `docs/uptime.md`), not an incident procedure
(see `docs/incident-response.md`), and not a technical design. Where this
policy and another document disagree about **who may authorise what**, this
policy governs once adopted — and until adoption, the stricter rule wins.
Where they disagree about **how** to do something, the technical document
governs.

**Code truth (read before relying on this policy).** The permissions in §2
are stated against the code as it exists on the local branch at the time of
writing, not against what the policy wishes existed. Every gap between the
policy and the code is named in the role definition as a **gap**, with the
work required to close it. A policy statement never makes a missing control
real.

## 1. Principles

These eight principles govern every decision under this policy. When two
rules appear to conflict, the principle decides.

1. **The owner is the final authority.** Shah Jahan Indher decides
   everything consequential. No role, document, automation, or agent can
   override, extend, or stand in for the owner's decision. The owner's
   authority is exercised through (a) a live, specific approval in chat
   (e.g. "Push kardo" for that push), (b) an action the owner performs
   themself in a dashboard, or (c) a written decision recorded in the
   decision log (§10). Silence is never approval. What counts as a live
   approval — its form, scope, confirmation, and expiry — is defined in
   §3.1; a bare "ok" or "haan" is not one unless the scope was stated
   and restated there.
2. **No action without authority.** Every consequential action needs a
   named authority: this policy, a recorded owner decision, or a live
   owner approval for that exact action. If no authority can be named,
   the action does not happen.
3. **Least privilege.** Every actor holds the minimum access needed for
   its named task, for the shortest time needed, and no more. Broad or
   standing access is a defect, not a convenience.
4. **Fail closed.** When a check cannot run, a credential is missing, a
   state is unknown, or an approval is unclear, the safe action is to
   stop — not to proceed. (This is already the design of the refresh
   guard, `requireAdmin`, `CRON_SECRET` auth, and the SSRF guard; it is
   the design this policy extends to authority itself.)
5. **Separation of duties.** The actor that proposes an action is never
   the actor that approves it, and the actor that approves it is never
   the only record of it. With one operator this is achieved by:
   (a) the agent proposes, the owner disposes; (b) a destructive step
   needs a **separate** explicit approval from the routine step that
   precedes it; (c) the agent independently reviews evidence before the
   next step is taken.
6. **Every consequential action is auditable.** An action that cannot be
   logged, reviewed, and reversed-or-explained afterwards must not be
   taken. If the audit write fails, the failure is surfaced, never
   hidden (§7.1).
7. **No standing broad access for automation.** An automation holds only
   the credential for its named job, scoped to that job. No automation
   inherits owner credentials, and no automation may take a
   consequential action unless that action is named in §5 as automatic
   and all six conditions in §5.3 are met.
8. **A document never authorises an action by itself.** This policy, the
   incident-response draft, a runbook, and a report are procedures and
   proposals. None of them is permission. Permission comes only from
   the owner, for a named action, at a named time.

## 2. Roles and permissions

### 2.1 Owner — Shah Jahan Indher

**Definition.** The publisher and sole operator of SmartBuy AI. Holds the
dashboard accounts verified as owner-controlled: Supabase (project
`inejitcvexpghejhuuko`), Vercel, GitHub, CJ Affiliate (CID 8130731),
Impact.com, Stripe, PostHog. **Ownership unverified:** cron-job.org jobs
(the scheduler is the established mechanism, but the jobs' existence and
firing are unverified, SV-30) and UptimeRobot (existence unverified,
SV-30). **Planned, not yet configured:** Sentry (a free project is a
Phase 1.5 item, §8) and Resend (ops mail once configured, §8 Phase 1.3).
Unverified ownership is never presented as fact.

**Basis in code today.** Procedural only. There is **no code-level "owner"
role distinct from admin**: admin access is `profiles.role_id →
roles.name = 'admin'` plus a `roles.permissions` JSONB containing `'*'` or
`'admin:access'` (`lib/admin-role.ts:91`; enforced by `requireAdmin`,
`lib/api/middleware.ts:55-84`, fail-closed). The owner's authority is
therefore enforced by **process** — who holds the dashboards and who gives
the live approval — not by the application. That is acceptable while the
process holds, and fragile if credentials are ever shared. (Survival Task 1
§7; auth audit §15.)

**Permissions (ALLOW).** Everything in §3, subject to the approval rules
there. In particular only the owner may: approve a push (which deploys — see A4), or a
migration; create, rotate, or delete a secret; apply or roll back a
migration; delete production data; create or delete accounts; apply to an
affiliate program; spend money; change this policy; name a Survival
Controller, a Break-Glass Designee, or a Developer/Helper; declare an
emergency state above YELLOW (§4).

**Delegation.** The owner may delegate a **named** action to a **named**
person for a **named** time window, in writing (§10). Delegation is never
blanket, never permanent, never transferable, and never covers the actions
in §3 marked "owner only, never delegable". A delegation that has expired
is no delegation.

### 2.2 Survival Controller — DOES NOT EXIST TODAY (proposed role)

**Definition.** A predefined role that may take a narrow, pre-authorised
set of protective actions during an incident, without waiting for a live
owner approval — because the owner approved the action set **in advance**,
in this policy.

**Basis in code today.** **None.** Nothing in the repo defines this role,
its permissions, or any protective action set (Survival Task 1 §7). There
is no scoped permission set, no action allowlist, and no audit trail for
automated protective actions. **Until the role is created, nobody holds it
and no protective action runs on its authority.** In the interim the owner
performs the controller's functions manually, and the AI agent may only
**propose** actions.

**Creation requirements (all owner-approved, §8 Phase 5).**
(a) A new role in the role system (`roles` table) with a narrow permission
set naming exactly the protective actions in §5.2 — nothing else.
(b) Every controller action writes an audit row (§7.1). For an action
that only displays, alerts, or suppresses a send, if the audit write
fails the action may still be taken, provided it is logged to the
incident record and to Vercel stdout and the failure is raised as a
separate audit-failure alarm. For any action that writes data, the
action is blocked if the audit write fails. **NOT IMPLEMENTED:** this
fallback is a future controller design requirement, not an available
mechanism — no controller-action incident-record write path exists;
`uptime_incidents` does not exist in the live database (migration 032
remains unapplied); and the audit-failure alarm and alert channel do
not exist. The controller's triggers must not depend on a single Auth
check: detection degrades to the shallow health signal when Auth is
unavailable (SV-01).
(c) A controller action is reversible or non-destructive by construction,
and every action notifies the owner through the ops alert channel (§5).
(d) The role is held by a named automation identity, never by a human
password and never by the owner's credentials.
Until (a)–(d) are all true, §5.2's "automatic" column is a **proposal**,
not a permission.

**Permissions (ALLOW, once created and only once created).** Exactly the
actions in §5.2 marked "Automatic" — and only those, only on their stated
triggers, only within their stated limits.

**Prohibitions (DENY, always).** Everything in §5.4 (never automatic),
plus: applying or reverting any migration; rotating any secret; deleting
any data; disabling RLS; changing auth configuration; creating or deleting
accounts; sending email to users or merchants; spending money; pushing or
deploying code; changing this policy; granting roles or permissions.

### 2.3 AI Development Agent (Muse)

**Definition.** The owner's AI assistant. It works on the owner's
instruction, on the owner's computer (a cloud VM), with read access to the
repo, docs, and connected accounts the owner has linked.

**Basis in code today.** **No machine identity, no scoped tokens, no agent
role exists.** The agent acts only through the operator (the owner, in
chat) with per-action owner approval. Any future agent automation without
scoped credentials would inherit broad access — a standing risk to design
against, not a live exposure. (Survival Task 1 §7.)

**Permissions (ALLOW).**
- Read-only inspection of the repo, docs, live site, and connected
  accounts the owner has linked (Gmail, GitHub, and similar), within the
  task the owner assigned. **Read minimisation:** the agent reads only
  the messages the task names (by sender, subject, or date), says what
  it read, and never opens or quotes a message containing credentials,
  reset links, or financial details unless the task specifically
  requires that message. Sign-in codes reach the agent only through the
  runtime's protected one-time-code flow, never by reading them out of
  email. Which accounts the agent may read is recorded in §10 (D-15).
- Local build, test, and verification on the local branch (typecheck,
  test suite, production build, lint, accessibility checks).
- Drafting documentation, reports, policies, SQL files, and emails for
  the owner to review — drafts are not actions.
- Proposing actions, with evidence, and preparing everything an action
  needs so the owner decides on a complete packet.
- Executing a named action **only** when the owner has given a live,
  specific go-ahead for that exact action (the per-push rule: "Push
  kardo" approves that push, and only that push).

**Prohibitions (DENY).** Unless the owner gives a live, specific go-ahead
for that exact action: no push; no deploy; no migration apply; no SQL
against production; no secret or setting change; no email sent; no account
created; no production data changed or deleted. A blanket brief
("complete everything", "don't stop", "sort everything out", "START
EXECUTION NOW") authorises **local investigation, build, and testing
only** — never a push, deploy, migration, email, credential change, or
production write. On any such brief the agent states the boundary up
front, splits safe-local from owner-gated, stops each gated action
individually, and never reports 100% completion while an external or
compliance gate remains open. "Stop" halts everything immediately, with no
finishing of in-flight work. "Jab kuch samajh na aaye to ruk jana" — when
something is unclear, the agent stops that item, records exactly what is
unclear, and puts it in the report; it never guesses, assumes, or works
around confusion.

**Confirmation gate (not an enforcement layer).** The runtime's
permission/approval cards are a confirmation gate: they ask the owner
before a sensitive action runs and record the decision. They do **not**
verify commit counts or file counts, do **not** enforce §3.1's scope
statements, and do **not** automatically expire an approval after a
branch or state change. §3.1 compliance therefore depends on the
agent's instructions and on the owner's review of what the card shows.
The confirmation gate must remain enabled for the agent's account.
Any request to disable or bypass it is itself an owner decision under
A19.

### 2.4 Automation Systems

**Definition.** Non-human actors that run on a schedule or on an event:
cron-job.org jobs, UptimeRobot monitors, GitHub Actions workflows, Vercel
deployments and (if ever configured) Vercel Cron, Supabase Edge Functions,
and the in-app check runner.

**Basis in code today.** Six CRON_SECRET-protected endpoints
(`lib/api/cron-auth.ts`: timing-safe comparison, minimum secret length 32,
fail-closed on missing or short secret; the six routes are price refresh,
alerts check, notifications process, notifications digest, uptime check,
predictions outcomes). The in-app uptime check runner auto-opens an
incident on two consecutive failures (`docs/uptime.md`) but notifies
**nobody automatically**. The backup workflow
(`.github/workflows/backup-dump.yml`) exists only on the unpushed local
branch, is secret-gated, and skips gracefully when `DATABASE_URL` is
unset — a green run with no artifact proves nothing. No Vercel Cron is
configured. UptimeRobot and cron-job.org are owner-side and unverified
from the repo (Survival SV-30).

**Permissions (ALLOW).** Exactly what is configured, with the credential
configured for that job — and nothing else. A cron job may call its one
endpoint. A monitor may check its one URL. A workflow may run its defined
steps. An automation may take a consequential action only when that action
is named in §5.2 as automatic **and** all six conditions in §5.3 are met.

**Prohibitions (DENY).** No automation may: apply a migration; rotate a
secret; delete data; disable RLS; change auth configuration; create or
delete accounts; send email to users or merchants; spend money; push or
deploy code; change its own schedule, credentials, or scope; or act
outside its configured job. An automation that cannot verify its
credential fails closed and logs the failure — it never proceeds
unauthenticated.

### 2.5 Developer / Helper

**Definition.** A human the owner names in writing for a specific task and
a specific time window — for example, the person who runs the G1 backup on
their own computer following the V3.1 guide.

**Basis in code today.** No helper is named and no helper holds any access.
The G1 backup is blocked on exactly this: no helper is confirmed, and the
database password is forgotten (reset-only, via the Supabase dashboard).
The owner has stated the backup will be done on their own PC after a RAM
upgrade (25 Nov 2026); until that happens, G1 remains pending.

**Permissions (ALLOW).** Exactly the named task, using the credentials the
owner provides for that task, on the machine the owner specifies, inside
the named window. The helper must return the evidence the task requires
(for G1: evidence E1–E8) for independent review before the task counts as
done.

**Prohibitions (DENY).** No production access beyond the named task; no
credential sharing or retention after the task; no independent decisions
(the helper follows the written guide and stops on anything unclear);
no disclosure of anything seen during the task; no reuse of credentials
for any other purpose. A helper's access expires at the end of the window
whether or not the task finished — renewal needs a new written naming.

**Naming requirement.** Before any helper work starts, the owner records
in §10: the helper's name, the exact task, the time window, and which
credentials were provided. Without that record, the helper has no
authority under this policy.

## 3. Approval matrix — who may authorise what

Read the table as: **Actor** = who performs the action; **Approval** = what
must exist before it happens. "Owner, live, per action" means a specific
go-ahead from the owner for that exact action at that time — a standing
permission, a past approval, or a blanket brief does not count. "Owner
only, never delegable" means no other actor may do it even with a
delegation (§2.1).

| # | Action | Actor | Approval required |
|---|---|---|---|
| A1 | Read-only inspection (repo, docs, live site, linked accounts) | AI agent, Helper, Automation (its own job) | None — within the assigned task |
| A2 | Local build / test / verify (typecheck, suite, build, lint, a11y) | AI agent | None — local only, nothing leaves the machine |
| A3 | Draft a document, report, policy, SQL file, or email | AI agent | None — a draft is not an action |
| A4 | Push commits to GitHub — **a push to `main` deploys to Vercel automatically** | AI agent (via owner instruction) | **Owner, live, per push** ("Push kardo" for that push). **A push approval IS the deploy approval**: Vercel deploys on push to `main` (README.md:10, 52; no `vercel.json`), so there is no separate deploy gate. The approval packet names the branch, the commit count, and the file count (§3.1). Workflow files (`.github/workflows/*`) go via the GitHub web UI, by the owner, because the push tool returns 403 on them. |
| A5 | Deploy to Vercel | — | **Merged into A4 in v1.1. No separate deploy gate exists** in this repo's configuration (Vercel auto-deploys on push to `main`). A code rollback is a push and needs the A4 approval. If auto-deploy is ever disabled (owner decision, Vercel dashboard), this row is restored as a separate gate. |
| A6 | Run read-only SQL (SELECT) against production | Owner (Supabase SQL Editor) | Owner — the owner runs it themself. The agent never holds live DB credentials and never runs production SQL. |
| A7 | Apply a migration to production | Owner (Supabase SQL Editor) | **Owner, live, per migration, one file at a time, only after G1 backup + restore proof (§7.3).** Pre-conditions: the file's pre-condition query passes; the M-0 version is re-queried after the file; the order in `migration-plan-m0-confirmed.md` (goal workspace, `~/workspace/goals/smartbuy-final-real-data-completion/files/`) is followed exactly — never from memory or from this policy's shorthand (035 NEVER; 044 skip — effect live). Before running a file, the owner confirms the file name, version string, and SHA-256 in chat; the agent states the expected M-0 result before the apply and the owner compares it after. |
| A8 | Roll back / reverse a migration | Owner | **Owner, live, per rollback, plus an export first.** There is no DOWN script for any migration; the chain's mitigation is guarded re-run (`docs/migration-rollback-notes.md`). A rollback that destroys data needs a separate explicit approval and a full snapshot. Before running a rollback statement, the owner confirms the statement's identity (file name, version, SHA-256) in chat, as in A7. |
| A9 | Destructive data operation (DELETE / TRUNCATE / DROP on production rows) | Owner | **Owner, live, per operation, plus a `cleanup_actions` row first** (migration 070 rule): documented reason + owner approval + full snapshot. Bulk delete is never routine. |
| A10 | View a secret | Owner only | Owner, in the provider's dashboard. Secrets are never pasted in chat, never committed, never shown to the agent, a helper, or a log. |
| A11 | Create / rotate / delete a secret (Supabase keys, Vercel env, Stripe keys, CRON_SECRET, webhook secrets) | Owner | **Owner only, never delegable, live, per secret.** Rotation on compromise follows incident-response playbook 4.1/4.4 and is recorded. |
| A12 | Change a production setting (Supabase Auth, RLS policy, Vercel env, provider dashboard) | Owner | **Owner, live, per change.** Disabling or weakening RLS is never a routine change and needs its own recorded decision. |
| A13 | Send an email (merchant, partner, affiliate network, user) | AI agent drafts; owner sends (or approves the exact send) | **Owner, live, per email** — the exact recipients, subject, and body. A draft approval is not a send approval. |
| A14 | Post a public notice (status page, social, in-app banner) | Owner | Owner, live, per notice. The incident template in `docs/incident-response.md` §5 is the format; nothing unverified is published. |
| A15 | Create / delete a user account; change a user's role | Owner | **Owner only, never delegable.** Role changes are recorded in the audit log; the live admin-role seed (`'*'` / `'admin:access'`) is verified, never assumed. |
| A16 | Apply to an affiliate program / network (CJ, Impact, Awin, Skimlinks, Best Buy, eBay EPN, etc.) | Owner | **Owner, live, per program.** Each application is a separate decision; a rejection or appeal is a separate decision too. |
| A17 | Spend money / buy anything / start a paid subscription (Supabase Pro $25/mo, PITR $100/mo, any paid tier) | Owner | **Owner, live, per purchase.** Standing rule: free tiers only unless the owner explicitly approves a paid tier for a named purpose. |
| A18 | Configure monitoring / alerting (cron-job.org job, UptimeRobot monitor, Sentry project, PostHog, log sink) | Owner | Owner, live, per configuration. The agent may prepare the exact steps; the owner creates the account and the job. |
| A19 | Change this policy, or adopt a new policy / procedure | Owner | **Owner only, never delegable.** Adoption is recorded in §10 with a date. A draft policy authorises nothing. |
| A20 | Name a Survival Controller, Break-Glass Designee, or Developer/Helper | Owner | **Owner only, never delegable,** in writing, with the scope in §2. Naming is recorded in §10 before the person acts. |
| A21 | Take down / unpublish a deal or product (never delete) | Admin (owner) via fact-check flow | Owner or admin, per item, with the reason recorded. Takedown preserves evidence; deletion is A9. |
| A22 | Re-list a taken-down deal or product | Admin (owner) | Owner, per item, only after a fresh fact-check passes with real observed prices. |
| A23 | Run the G1 backup / restore proof | Owner, alone or with a named Helper (§2.5) | Owner scope approval (given 24 Nov 2026) + evidence E1–E8 returned for independent review. A helper, if used, must be named in §10 before acting. Execution is blocked until the owner upgrades their PC RAM (25 Nov 2026). |

**Standing rules that override any ambiguity in this table.**
- The per-push rule (§2.3) survives every brief: a blanket authorisation
  never removes it.
- "Add all at once" means one combined batch of approved work, never
  drip-feed — it does not authorise anything unapproved.
- A task the owner asked for once does not authorise its repetition.
- If an approval's scope is unclear, the action waits. The agent asks
  once, with its proposal, and does not proceed on a guess.

### 3.1 Approval form, confirmation, and identity

A "live approval" is valid only when all of the following hold.

1. **Scope stated.** The approval names the action and its scope in the
   same message: for a push, the branch, the commit count, and the file
   count; for an email, the exact recipients, subject, and body; for a
   migration, the file name; for a secret, the secret name; for a
   destructive operation, the exact target and the snapshot taken.
2. **Scope restated.** The agent restates the scope when asking, and
   acts only on an approval of that restatement. A bare "ok", "haan",
   or emoji, with no scope stated or restated, is not an approval.
3. **Expiry.** An approval expires after 24 hours, or when the state
   it approved changes — whichever is first. A push approval does not
   survive new commits on the branch; a migration approval does not
   survive a changed M-0 result.
4. **Dashboard actions recorded.** An approval the owner gives by
   performing the action themself in a dashboard is recorded in §10
   within 24 hours (date, action, scope). An unrecorded dashboard
   action is not a recorded decision.
5. **Identity.** An approval is the owner's only when it comes from a
   channel the owner controls and can be attributed to the owner.
   **Residual risk (not yet fixed):** session cookies are JS-readable
   with a 400-day life (SV-12), any live session can reset the
   password with no current-password check (SV-10 / M-12), and there
   is no session revocation (SV-41). A stolen session can therefore
   give approvals that look like the owner's. Until M-12, SV-12, and
   SV-41 are fixed (auth audit §16 live checks; §8 Phase 4.1),
   high-risk approvals — push, migration apply, secret rotation, bulk
   delete, role change — must be confirmed through a second channel
   the owner names in §10 (D-12) or given in a fresh, re-authenticated
   session. A second-channel confirmation raises the bar; it does
   **not** prove identity, and this policy does not claim it does.
   Where identity cannot be reliably verified, the high-risk action
   stays blocked and waits for the owner.

## 4. Emergency states — GREEN, YELLOW, ORANGE, RED, BLUE

These states describe the system's condition and what may be done in it.
They are a **runtime concept**: the code must implement them before they
can be entered automatically. Today **none is implemented** — the states
exist in this policy as definitions and targets. YELLOW is the only state
reachable with code-only changes (Survival Task 1 §8); ORANGE, RED, and
BLUE need new mechanisms and owner adoption first. All five states are
**NOT IMPLEMENTED** today: no state machine, no declaration endpoint,
and no `/status` mode field exist in the code.

**Common rules for all states.**
- A state change is recorded (incident record + `/status` update) and
  audited (§7.1) at the moment it happens.
- Entering a worse state never grants a permission the actor did not
  already hold. In particular, no state permits any action in §5.4.
- Leaving a state requires the exit criteria in its row, verified — not
  assumed.
- Transitions above YELLOW need owner approval until a Survival
  Controller is defined and pre-authorised (§2.2). YELLOW entry may be
  automatic because it only degrades display; it never writes — and
  only when it satisfies §5.3's six conditions. No state entry is
  automatic unless §5.3's six conditions hold.

| State | Meaning | Entry criteria (any one) | What is allowed in this state | Exit criteria |
|---|---|---|---|---|
| **GREEN — NORMAL** | All systems nominal. | All 14 matrix systems at least PARTIAL with alerting live; refresh recording runs; one live price source; backup current. | Normal operation. All §3 rules apply unchanged. | Any entry criterion for YELLOW (below). |
| **YELLOW — DEGRADED** | Serve with reduced function, honestly labelled. | Refresh overdue >12h **or no-runs-recorded >12h**; DB degraded in the health body; error-rate spike; AI provider budget exhausted; eBay budget `backend:'unavailable'`. | Degraded banners; DB-error rendered as 503 "temporarily unavailable" instead of 404 (SV-07); list pages show "catalog temporarily unavailable" (SV-56); stale-price badges everywhere; readiness endpoint reports degraded (SV-09); `/status` staleness threshold (SV-34). **Display only — no writes change.** | The triggering condition clears and one successful refresh run is recorded; then return to GREEN. |
| **ORANGE — PROTECTIVE** | Shed load, freeze writes, disable features to protect the core. | DB outage >15 min; Auth outage; sustained abuse (rate-limit fallback active); provider spend approaching cap. | Feature disable via kill-switch (per-feature); load-shedding (AI legs, digest, non-essential jobs off); write-freeze (intake/refresh pause); rate-limit tightening. **Requires the kill-switch mechanism — none exists today (treat as UNVERIFIED; confirm by grep before designing ORANGE around it).** | Underlying outage/abuse ends; frozen writes resume only after a fresh verification run; then YELLOW, then GREEN. |
| **RED — EMERGENCY** | Contain an active incident. | Confirmed breach; key compromise; poisoned catalog; data-loss event (incident-response draft SEV-1). | Incident-response playbooks (§4 of that draft); cron jobs feeding the incident disabled; affected deals/products taken down (unpublish, never delete); `/status` incident record updated; session revocation and key rotation **by the owner** (playbooks 4.1/4.4). | Containment confirmed; scope of damage established from `error_log`/logs (requires SV-27 fixed first). Then BLUE. |
| **BLUE — RECOVERY** | Restore service and data, verify, return to GREEN. | Entered only from RED, when containment is confirmed. | Restore from the G1 artefact (or the adopted backup path) to a staging project first; verify row counts and a sample of products/prices; rollback rehearsal; verification checklist (Survival §10). | Restore verified (row counts + checksums + smoke tests); rollback rehearsed; 040+052 applied; one successful refresh run recorded; monitors green for 24h. Then GREEN. |

**Feasibility today (honest).** GREEN: **No** — Price Engine, Alerts,
Backups, and Recovery are MISSING; 040 is unapplied; no live price source
exists. YELLOW: **Yes, with code-only changes + push approval** — most
pieces already exist (stale badges, honest empty states, fail-closed
guards, the `getFreshnessStatus` three-state helper, unused on the product
page). ORANGE: **No** — no kill-switch mechanism identified; needs design
work + owner pre-authorisation. RED: **No** — the incident-response
procedure is an unadopted draft, there is no paging channel, no session
revocation, no verified support mailbox. BLUE: **No** — entirely unproven
(no backup, no restore test, no rehearsal, no DOWN scripts).

## 5. Protective actions — automatic vs owner-approved

This section is the decision list the Survival Task 1 audit proposed (§9),
adopted into this policy as **proposals**. Nothing here runs automatically
until §5.3's six conditions are all true for that action.

### 5.1 The rule

An action may run automatically **only** when it is listed in §5.2 as
"Automatic" **and** all six conditions in §5.3 hold. If any condition
fails, the action is a **proposal** the agent or the system surfaces to the
owner — it does not run. An action listed as "Owner approval" always needs
a live owner approval at the time, even in an emergency (except §6's
narrow emergency powers, which are themselves pre-approved here and only
when §6's conditions hold).

### 5.2 Action table

| # | Trigger | Action | Automatic? | Owner approval needed |
|---|---|---|---|---|
| P1 | Guard-error returned on 2 consecutive cron invocations (observed in the endpoint response body — `skipped: true, reason: 'guard-error'` — not in run rows, because a guard-error writes no run row). **NOT IMPLEMENTED — no observer:** no mechanism reads endpoint response bodies today (no log sink, no Vercel-log reader, no cron-job.org body-matching configured), so P1 cannot fire as defined; the observable signal today is the monitor's `no-runs-recorded`/`overdue` status on `/status`. | Page the owner (once the alert channel exists, SV-29); mark `/status` RED; keep returning `skipped: true` and surface the guard-error on `/status`. The app cannot stop the external scheduler (cron-job.org) and does not claim to. | Automatic, once the alert channel exists | Yes — alert channel + threshold (adoption decision) |
| P2 | Refresh status `overdue` **or `no-runs-recorded`** for >12h (dead-man's switch) | Page the owner; show a RED banner on `/status` and admin home; disable price-drop alert *sending* (alerts would be computed on stale prices) for at most 24 hours; if no fresh run lands within 24 hours, escalate to the owner through the fallback channel and re-enable sending with a staleness label — alerts are never silently off indefinitely. All of the above is future behaviour once implemented; no suppression, escalation, or paging mechanism exists today. | Automatic, once the alert channel exists | Yes — alert suppression is a behaviour change |
| P3 | DB probe `down` in the health body, confirmed (two consecutive failed DB probes — never on the auth-probe artifact, which reports `auth: down` by design for anonymous callers; no DB-probe consecutive-failure counter exists today) | Serve degraded mode automatically: product pages render 503 "temporarily unavailable" instead of 404 (SV-07); list pages show a "catalog temporarily unavailable" banner (SV-56); pause intake/refresh writes; auto-resume when the DB probe recovers; page the owner on pause and on resume. All of the above is future behaviour once implemented; no write-pause, auto-resume, DB-probe consecutive-failure counter, or paging mechanism exists today. | Automatic, once YELLOW mode is implemented | Yes — degraded-mode behaviour (adoption decision) |
| P4 | Rate-limit fallback to the in-memory bucket | Log LOUD + surface an `enforcement:'per-instance'` warning on `/admin/health` (SV-35, SV-23) — no `/admin/health` page exists today, and no such surfacing is implemented | NOT IMPLEMENTED — intended automatic behaviour once implemented | No (code-only surfacing) |
| P5 | eBay budget `backend:'unavailable'` | Log LOUD + surface on `/status` + `/admin/health` (no `/admin/health` page exists today); fail closed for server-side refresh/admin callers, keep fail-open only for public search (SV-25) | Automatic, once implemented | Yes — the fail-closed change for server callers |
| P6 | AI quota running per-instance in production | Admin warning on `/admin/ai` + log LOUD at startup (SV-23) — the page exists but no quota warning is implemented | NOT IMPLEMENTED — intended automatic behaviour once implemented | No (code-only surfacing) |
| P7 | HF 401/403 (token rejected) | Stop spending HF budget immediately; set a persistent "token rejected" admin flag that survives budget exhaustion (SV-53) — no such flag exists today | NOT IMPLEMENTED — intended automatic behaviour once implemented | No (code-only) |
| P8 | Uptime check, 2 consecutive failures | Auto-open an incident (code exists locally only; the `uptime_incidents` table is missing live, migration 032 unapplied) **+ page the owner** (missing — SV-29, SV-55) | Automatic, once the paging channel exists | Yes — paging channel |
| P9 | Error-log critical-row rate spike (after 048 is applied) | Page the owner; open an incident with the top error signatures attached (SV-27) | Automatic, once 048 is applied and the channel exists | Yes — alert channel |
| P10 | DLQ entry lands | Admin alert + retain the entry durably (requires the SV-47 fix first) | Automatic, once implemented | Yes — alert channel |
| P11 | New admin session from an unrecognized context, or a password change | Email the account owner (requires a verified email + Resend configured) | Automatic, once wired | Yes — notification wiring |
| P12 | `apiSuccess` 200 with `status:'failed'` / `ok:false` on a cron-invoked route | Emit a monitor event so cron-job.org body-matching can fail the job (SV-26, SV-19) — no monitor-event emitter exists and no body-matching is configured | NOT IMPLEMENTED — intended automatic behaviour once implemented | No (code-only event) |

### 5.3 Six conditions for "automatic"

1. **Named here.** The action is listed in §5.2 with its trigger, its
   exact behaviour, and its limits. An action that is not listed does
   not run.
2. **Implemented in code.** The trigger and the action exist in the
   deployed code — not in a draft, a plan, or a local branch.
3. **Tested.** The action has been exercised (in a test or a rehearsal)
   and its behaviour recorded; a false trigger does not cause harm.
4. **Logged.** Every run writes an audit row (§7.1) naming the trigger,
   the action taken, and the actor (the automation identity). If the
   audit write fails, the §2.2(b) fallback applies: display/alert
   actions proceed with an incident-record + Vercel stdout log and a
   separate audit-failure alarm; data-writing actions are blocked.
   **NOT IMPLEMENTED:** the fallback is a future design requirement —
   no controller-action incident-record write path exists, the
   `uptime_incidents` table does not exist live (migration 032
   unapplied), and the audit-failure alarm does not exist.
5. **Reversible or non-destructive.** The action changes display, sends
   an alert, pauses a job, or suppresses a send — it never deletes,
   migrates, rotates, or deploys.
6. **Notifies the owner.** The owner is told through the ops alert
   channel at the time the action runs, with what happened and why. If
   the notification cannot be confirmed delivered, the action is
   recorded as `notified: false` on `/status` and in the audit log,
   and is escalated to the fallback channel (named in §10, D-5). An
   action whose notification fails is never treated as notified. One
   email channel is not assumed sufficient: the fallback channel is
   required, and both channels are re-tested monthly (§7.3 item 12).
   **NOT IMPLEMENTED:** no alert channel, fallback channel, or
   delivery-failure detection exists today (D-5 open), and no monthly
   alert testing is configured. Until they exist, condition 6 cannot
   be satisfied and no §5.2 action becomes automatic.

### 5.4 Explicitly NEVER automatic

Applying any migration; rotating any secret; deleting any data; disabling
or weakening RLS; changing auth configuration; creating or deleting any
account; sending email to users or merchants (other than the P11 owner
notification, once wired); spending money; pushing or deploying code;
changing this policy; granting roles or permissions. These remain
owner-gated in every state, including RED and including owner-unavailable.
There is no exception: §6 defines no emergency power that overrides
this list (v1.1 — E5 was removed; see §11).

## 6. Owner-unavailable emergency procedures

### 6.1 The problem this section solves

The owner is a single operator. If the site goes down, the catalog is
poisoned, or a key is compromised while the owner cannot be reached,
waiting is itself a decision — and sometimes a costly one. This section
defines what may happen without the owner, and — just as importantly —
what may **never** happen without the owner. Its default is **fail
closed**: if no designee is named, or the designee cannot be reached, or
the situation is not SEV-1/SEV-2, **everything waits**. **Today, §6
defines no emergency power that may be exercised (see §6.5).** The
designee's only current function is to declare, record, and notify
(§6.4) — not to act.

### 6.2 Definitions (the owner sets the numbers in §10, D-3)

- **SEV-1 event:** site down; data breach or suspected breach;
  service-role key or admin account compromised; live catalog
  poisoned; personal data exposed.
- **SEV-2 event:** degraded service; a core flow broken; wrong
  prices/deals live in limited scope; a dependency outage affecting
  shoppers.
- **Owner unreachable (SEV-1 / SEV-2):** no reply from the owner
  within the window the owner set in §10 (D-3) for that severity,
  counted from the first contact attempt.
- **SEV-3/SEV-4:** no emergency powers exist. The work waits for the
  owner.
- **The windows are NOT SET.** The 2-hour / 8-hour numbers proposed in
  v1.0 are removed: they had no evidence basis, and a single owner
  who sleeps ~7–8 hours would be "unreachable" every night. The owner
  sets the windows in §10 (D-3), together with the contact channels
  and a night-hours rule (for example, windows doubled between
  23:00–07:00 PKT, or no declaration on time-of-day alone without a
  second confirmation). **Until D-3 is complete, §6 is inoperative:**
  no declaration is possible and no emergency power exists. The
  Break-Glass Designee (§6.3) must be named before any window applies.

### 6.3 Break-Glass Designee

A **Break-Glass Designee** is a named human the owner appoints in writing
(§10) to act under this section when the owner is unreachable. The
appointment records: the person's name, contact details, the scope of
their emergency powers (which items of §6.5 — **currently none; the
allowlist is empty**), and an expiry date for the appointment. **Naming
a designee grants no power by itself.** The appointment is reviewed at
every policy review (§9) and
expires automatically on its date unless the owner renews it.

**If no designee is named, nobody may act under this section.** The AI
agent, an automation, and any unnamed helper have no emergency powers.
Today, **no designee is named** — so today, everything waits for the
owner.

### 6.4 Declaring owner-unavailable

The designee — and only the designee — may declare the owner unavailable,
and only after all of these steps:
1. Attempt contact through **at least two channels** (for example, chat
   and email/phone) and record each attempt with a timestamp.
2. Wait out the full window the owner set in §10 (D-3) for the event's severity. If no window is set, no declaration is possible — §6 is inoperative.
3. Record the declaration in the incident record: the event, the
   severity, the contact attempts with timestamps, and the powers the
   designee intends to use (currently none — §6.5 defines no power).
4. State the declaration to the owner in writing (chat/email) so the
   owner sees it on return.
A declaration made without these steps is not a declaration under this
policy, and any action taken on it is unauthorised. A declaration
records the situation and notifies the owner; it does not authorise
any action, because §6.5 defines no power to exercise.

### 6.5 Emergency powers — NOT IMPLEMENTED: no power is in force

**No emergency power is in force.** The designee may take no
emergency action today. The powers proposed in v1.0 are removed or
marked NOT IMPLEMENTED in v1.1, because no scoped mechanism exists to
exercise them without sharing the owner's dashboard credentials —
which this policy forbids. Password sharing and shared dashboard
credentials are never permitted, under any circumstances.

| # | Proposed power | Status in v1.1 |
|---|---|---|
| E1 | Disable a cron job that is feeding bad data (cron-job.org) | NOT IMPLEMENTED. Needs cron-job.org access; no scoped credential exists. |
| E2 | Take down a poisoned deal or product via the fact-check flow | NOT IMPLEMENTED. Needs a pre-created designee admin account, which does not exist; creating one is A15 (owner only, never delegable). |
| E3 | Update the `/status` incident record and the public notice | NOT IMPLEMENTED. Needs admin access to the status record; no scoped credential exists. |
| E4 | Put the site (or the affected feature) into maintenance / degraded display via the Vercel dashboard | NOT IMPLEMENTED. Needs Vercel dashboard access; no scoped credential exists. |
| E5 | Rotate a **compromised** secret | **REMOVED in v1.1 (AP-01).** Secret rotation is owner-only, never delegable (A11). No designee may rotate a secret, even if pre-authorised. |

A power may be added only when its scoped, pre-created credential
and its mechanism are designed, tested, and approved by the owner in
§10 (D-4). Until then, the designee's only function is §6.4
(declare, record, notify). **No designee currently has emergency
authority.**

### 6.6 Hard prohibitions — even in an emergency, even by the designee

Applying or reverting any migration; rotating any secret; deleting any data; disabling or
weakening RLS; changing auth configuration; creating or deleting any
account; sending email to users or merchants; spending money; pushing or
deploying code; changing this policy; granting roles or permissions;
naming another designee; extending the designee's own powers or window.
If the incident needs one of these, the incident waits for the owner.
That is the deliberate trade-off of this policy: a contained incident
that waits is safer than an uncontained action taken without authority.

### 6.7 Time-box, reporting, and review

- Emergency powers expire **24 hours** after declaration, or when the
  owner returns, whichever is first. (Proposed — the owner sets the
  number in §10.) With no emergency powers in force (v1.1), this
  section governs the declaration itself: the declaration ends when
  the owner returns, and the owner reviews it within 7 days as below.
- Every emergency action is logged in `admin_audit_logs` (§7.1) and in
  the incident record at the time it is taken. If the audit log is
  unavailable, the action is logged in the incident record and in a
  dated note the owner will see — an action with no record is an action
  that did not happen under this policy.
- The designee reports every action to the owner immediately on the
  owner's return, in writing.
- Within **7 days**, the owner reviews every emergency action. Any action
  the owner disagrees with is reversed where possible and recorded. The
  review is appended to the incident-response log (§9 of that draft) and
  to this policy's decision log (§10).
- After the review, the owner decides whether the designee's appointment
  continues, narrows, or ends.

### 6.8 What the AI agent may do while the owner is unavailable

Read-only diagnostics; draft the incident record; prepare proposed
actions with evidence; keep the owner informed through any channel the
owner has configured. The agent **never** acts under §6 — it has no
emergency powers, and a designee's instruction to the agent does not
transfer any power, because the designee holds none. If the designee asks the
agent to do something the designee could do themself, the agent prepares
it; the designee performs it.

### 6.9 Succession — permanent incapacity (not temporary unreachability)

§6.1–§6.8 cover the owner being unreachable for hours. They do not
cover the owner being permanently unable to act — serious illness,
death, or a lost account with no recovery path. For a single-owner
business that gap would strand the business behind accounts only the
owner can access, and this policy's fail-closed default ("everything
waits") would become permanent.

- The owner names a successor in §10 (D-14), or explicitly records
  "none".
- The owner keeps a sealed, offline-stored account-recovery pack:
  which accounts exist (Supabase, Vercel, GitHub, cron-job.org,
  UptimeRobot, CJ, Impact, Stripe, PostHog, Sentry, Resend), how each
  is recovered, and the conditions under which the successor may use
  it. The pack is stored offline — never in the repo, never in chat,
  never in an email.
- The successor's authority begins only on the stated condition (for
  example, the owner's confirmed permanent incapacity) and is limited
  to recovering access and keeping the service running until the
  owner — or the owner's estate — decides otherwise.
- The pack and the successor's name are reviewed at every policy
  review (§9). Until D-14 is complete, this section records the gap;
  it does not fill it.

## 7. Audit logging, permission isolation, recovery

### 7.1 Audit logging — what must be recorded, and how

**Every consequential action leaves a record.** A record contains, at
minimum: the actor (who — user id, role, or automation identity), the
action (what — a stable action string), the target (what was acted on —
type + id), the details (before/after where it matters), the approval
reference (which §3 row, which §10 decision, or which live approval),
the timestamp (PKT), and the IP address where the code captures it.

**Where records live today (code truth).**
- `admin_audit_logs` — the admin trail. Written by `recordAdminAction`
  (`services/admin.ts:243`), which **never throws** and returns
  `{ok: boolean}` so a caller can surface `auditLogged: false` instead
  of silently losing the trail. Read by `getAdminAuditLogs`
  (`services/admin.ts:183`), which returns `{logs, error, tableMissing}`
  and answers 503 — never an empty list — when the table is missing.
  Called from 18 files (plus its definition in `services/admin.ts`). **Gap:** whether the `admin_audit_logs` table
  and its amended policies (migration 017) are live is **unverified** —
  the Phase 0.1 queries decide it, and the product-verification policy
  records the audit log as "almost certainly still tamperable live".
  Until that check passes, no claim is made that the admin trail is
  tamper-proof.
- `audit_logs` — the pipeline trail (`services/audit-logs.ts:29`), kept
  separate from admin actions by design.
- `error_log` — does **not exist live**. Migration 048 is written but
  unapplied, so `logApiError` (~200 API routes) discards durable error
  history to a debug line (SV-27). Applying 048 is a P2 roadmap item
  (§8).
- Vercel stdout (structured JSON via `lib/config/logger.ts`) is the
  fallback record. Measured 25 Nov 2026: **827** `logger.` call sites;
  **1,832** references under a broader log-function pattern (`logger.` +
  `logApi*` + `logError` + `logWarn` + `logInfo` + `logDebug` + `log(`);
  **0** raw `console.*` calls outside the logger implementation (the 4
  `console.` occurrences elsewhere are strings/comments, not calls; the
  4 `console.` calls inside `lib/config/logger.ts` are the implementation
  itself). The two counts measure different things and must not be
  mixed. There is no external log sink, no retention config, and no
  log-based alerting (SV-54).
- **Live vs local.** "Code truth" in this policy means the local branch
  (`overnight-repair-2026-11-23`, HEAD `35128f8`); the live site runs
  remote HEAD `aa501900`. The uptime auto-promote insert
  (`lib/uptime.ts`) is local-only and is absent from remote HEAD
  `aa501900`; `uptime_incidents` is not present in the live database
  (migration 032 unapplied).

**Rules.**
1. Any action that confers verification, changes data, changes a role,
   or spends money **must** have an audit row. If the audit write
   fails, the response surfaces `auditLogged: false` — the action is
   not silently treated as logged. For automated protective actions,
   the §2.2(b) fallback applies (incident record + Vercel stdout +
   audit-failure alarm for display/alert actions; data-writing actions
   blocked).
2. Audit rows are **append-only**: never edited, never deleted. A
   correction is a new row that references the old one.
3. Audit reads are honest: a missing table, a failed query, or an empty
   result is reported as such, never as an empty list that implies
   "nothing happened".
4. Retention: `admin_audit_logs` is kept for a proposed **24 months**
   (owner to confirm in §10, D-8); IP addresses are retained only as
   long as the row they belong to. The retention window is decided
   after the 017 tamper check passes — indefinite retention of a
   tamperable log is not a record. `error_log` retention is decided
   when 048 is applied. Deleting audit rows needs the same approval
   as a bulk delete (A9) and is never routine.
5. No audit-log alerting exists today. Adding it (alert on a spike of
   admin actions, or on an action outside the allowlist) is a P4 item.

### 7.2 Permission isolation — how access is kept apart

- **One identity per actor.** The owner, each admin user, each helper,
  each automation job, and (once created) the Survival Controller and
  the agent identity each hold their own credential. Credentials are
  never shared between actors, and a credential is never pasted in chat
  or committed to the repo.
- **Service-role key discipline.** The service-role key bypasses all RLS
  (`lib/supabase/service.ts`); compromise of it bypasses every database
  control at once. It lives in Vercel env vars only, is never logged,
  and is rotated on any suspicion of compromise (playbook 4.1) by the
  owner. Code that uses it must re-check the caller's admin status
  (`assertAdminServiceAccess`, `lib/admin-role.ts:187`) — and the
  known gap is stated plainly: that re-check is opt-in per service, and
  `services/admin-products.ts` (18 exported functions) performs **zero**
  such checks today (SV-11 / H-6). Closing it is a P3 roadmap item, and
  it needs the public/admin split decision first.
- **Scoped credentials for automation.** `CRON_SECRET` (minimum 32
  characters, timing-safe comparison, fail-closed) authenticates the six
  cron endpoints and nothing else. `SMART_HOME_WEBHOOK_SECRET` (minimum
  16 characters) is the only shared secret found in the codebase. A new
  automation gets its own scoped credential; it never inherits the
  owner's.
- **Secret rotation schedule.** `CRON_SECRET` and webhook secrets
  rotate at least every 12 months, immediately after any helper task
  that used them, after any suspected exposure, and after any designee
  appointment ends. Each rotation is recorded in §10 (date and secret
  name — never the value).
- **Admin is role-based, not password-based.** Admin access is the
  `roles` row (`name = 'admin'` + permissions `'*'` or
  `'admin:access'`), resolved through `requireAdmin`. There is no shared
  admin password to leak. The live admin-role seed must be verified
  (auth audit §16), never assumed.
- **Dashboard-account two-factor authentication (precondition for
  adoption).** Before this policy is adopted, the owner enables
  two-factor authentication (or passkeys where supported) on GitHub,
  Supabase, Vercel, and Google, and stores the recovery codes offline.
  Confirmation is recorded in §10 (D-13). A single phished dashboard
  password bypasses every control in this policy, because the attacker
  does not need the agent, the policy, or an approval.
- **No standing access for the agent or for automation.** The agent holds
  no production credential. An automation holds only its job's
  credential. The Survival Controller and agent identity (scoped tokens)
  must be created as separate credentials before any agent automation
  exists — designing them is prerequisite work, not a quick grant.
- **Separation of duties with one operator (§1.5).** The agent proposes,
  the owner disposes; a destructive step needs a separate explicit
  approval from the routine step; the agent independently reviews
  evidence before the next step.

### 7.3 Recovery requirements

No recovery claim is made without a demonstrated test. The requirements
are the Survival Task 1 §10 list, restated here as policy:

1. **G1 backup proof (E1–E8)** — dated `pg_dump --schema=public
   --format=custom` (timestamp + size + SHA-256) + `pg_restore --list`
   (toc.txt) + six scope checks A–F + throwaway-project restore +
   Step 7 checks + S7 selective-restore proof (merchants + currencies +
   merchant_products into a second throwaway; expect 40
   merchant_products + 20 orphans). Scope is owner-approved (24 Nov
   2026); **execution is not started** — pending the owner's PC RAM
   upgrade (25 Nov 2026). **No migration may be applied until G1
   passes.** This is the gate that governs §3 A7.
2. **Restore smoke test (backup workflow)** — `backup-dump.yml` added
   via the GitHub web UI + `DATABASE_URL` Actions secret set + one
   manual run + artifact confirmed + restore smoke-test pass.
3. **Rollback rehearsal** — code rollback on a non-production deployment,
   recorded with timings; database rollback path documented per
   migration. No DOWN script exists for any migration; the chain's
   mitigation is guarded re-run.
4. **RPO/RTO measurement** — measure actual restore time from the G1
   artefact; record RPO/RTO (currently explicitly "Unproven"). Owner
   decision: Supabase Pro ($25/mo, PITR) vs manual `pg_dump` (§10, D-9).
5. **Migration verification (owner SQL)** — Q-040a–f for 040 (Phase A
   §4.4; Q-040e expects **3** CHECK rows, not 2); Phase 0.1 queries for
   045/047/017/016/018/055–058 object-level proof; pre-condition queries
   for 052 (0 or 1 `running` rows), 054/056/045 (no live duplicates),
   048 (table absent before apply).
6. **Refresh re-enable proof** — after 040 applies, one
   `price_refresh_runs` row appears after the next cron fire;
   guard-error stops; a run reaches `completed` or
   `completed_no_live_source`.
7. **Cron/UptimeRobot existence proof** — cron-job.org dashboard (4 jobs
   enabled, last-run timestamps, response bodies) + UptimeRobot
   (monitor "Up", alert contact attached), saved as evidence.
8. **Sentry proof** — `POST /api/v1/admin/sentry-test` produces an event
   in Sentry → Issues; alert rule "SmartBuy — new issue" created.
9. **PostHog proof** — fresh-profile browser test + owner checks PostHog
   → Live Events for the five event names.
10. **Upstash proof** — `/admin/ai` shows `enforcement:'shared'`; a live
    burst returns 429.
11. **Live auth proof** — one real Google sign-in → dashboard → refresh
    → logout → sign-in again on the live site; expired/invalid callback
    link; live `Set-Cookie` flags; service-role key present in
    Production (auth audit §16).
12. **Alert-channel proof** — one end-to-end test of the chosen ops
    channel (trigger a test overdue/failing state and confirm the page
    arrives) **and the fallback channel (D-5), tested the same way**.
    Both channels are re-tested monthly by the owner and the result
    recorded in §10. Impossible today; requires SV-29 first.
13. **Incident walkthrough** — one tabletop run of incident-response
    playbook 4.2 (poisoned catalog) after owner adoption.
14. **Data-integrity proof** — orphan resolution evidence export →
    quarantine → re-link/delete (approvals A-D2–D5) before 077; 077 Step
    2 in-file orphan-count gate added and re-reviewed.
15. **Staleness communication proof** — after a fresh run, product pages
    show a current "Prices last checked" date; `/compare` badges,
    `/status` last-run, and admin refresh-runs all agree.

## 8. Implementation roadmap

Phases are sequential where a dependency is named. Every item names the
owner approval it needs and the evidence that proves it done. Nothing in
this roadmap is authorised by the roadmap itself — each item needs its
§3 approval at the time.

**Phase 0 — Adoption (owner only, this week).**
- 0.1 Adopt, amend, or reject this policy (§10, D-1). If amended, the
  amendment is recorded with a date.
- 0.2 Name the Break-Glass Designee — or explicitly record "none"
  (D-2). Set the owner-unavailable windows, contact channels, and
  night-hours rule (D-3). Note that no emergency power is in force
  (D-4) — the allowlist is empty until a scoped mechanism exists for
  a power.
- 0.3 Choose the ops alert channel **and the fallback channel**
  (D-5); confirm the paging email and whether the support mailbox
  (`support@smartbuy.ai`) is monitored; set the monthly re-test.
- 0.4 Record all decisions in §10. Acceptance: the decision log is
  complete and dated.
- 0.5 Enable two-factor authentication on all dashboard accounts
  (GitHub, Supabase, Vercel, Google) and store the recovery codes
  offline (D-13) — a precondition for adoption, not a later hardening
  item.

**Phase 1 — P0 survival (owner-gated, sequential).**
- 1.1 G1 backup + isolated restore proof (SV-04, SV-32). Owner + helper,
  V3.1 guide, E1–E8 for independent review. Blocks: all migration
  applies. (Pending the owner's PC RAM upgrade.)
- 1.2 Apply migration 040 (SV-02). Owner SQL Editor; verify a run row
  after the next cron fire (§7.3 item 6). Blocks: 052, 076, refresh
  visibility.
- 1.3 One ops alert channel **plus the fallback channel** (SV-29).
  Cheapest: UptimeRobot email for downtime + Resend for ops mail once
  configured; wire refresh-monitor non-ok states + 2-consecutive
  uptime failures; wire both channels to the §5.3 condition 6
  fallback (escalate on undelivered notification).
- 1.4 Verify cron-job.org + UptimeRobot exist and fire (SV-30).
  Dashboard evidence saved.
- 1.5 Sentry DSN + alert rule (SV-28). Free project, Vercel vars, test
  event, rule. Acceptance: §7.3 items 1, 6, 7, 8, 12 are evidenced.

**Phase 2 — Push the local fixes (one live "Push kardo"; 25 commits;
6 workflow files via the GitHub web UI).**
- 2.1 Demo-deal expiry filter (SV-15) + deal removal after G1 (separate
  approval, the owner's sequencing rule: G1 first, then REMOVE with its
  own approval).
- 2.2 Middleware `getUser()` guard: try/catch + timeout + fail-open for
  public routes (SV-01).
- 2.3 Supabase client timeouts/retries (SV-06); DB-error vs not-found
  distinction (SV-07); loadError banner (SV-56); `getFreshnessStatus`
  on the product page (SV-57); `/status` staleness threshold (SV-34);
  readiness endpoint (SV-09). This is the YELLOW implementation (§4).
- 2.4 Guard-error → 503/monitor event + skipped-run row (SV-02); chain
  retry into alerts/check + try/finally `finishRefreshRun` (SV-21,
  SV-48); 23505 → `run-in-progress` mapping (SV-17).
- 2.5 Correct the four stale "fails open" headers (SV-44) and the BullMQ
  doc (SV-61); add the API-route guard inventory test (SV-62).
- 2.6 `apiSuccess` 200-on-failure convention (SV-26): typed
  `apiPartial`/207 + repo-wide body-reading test; ai-search error-kind
  propagation (SV-50); /scan 503 on engine failure (SV-51).
  Acceptance: the verification gate is green on the pushed HEAD
  (tsc 0, full suite 100%, clean build, lint 0, a11y 43/43) and the
  live site is re-checked.

**Phase 3 — Migrations after G1 (owner SQL, one at a time, in order).**
- 3.1 Apply migrations in the exact order in
  `migration-plan-m0-confirmed.md` (goal workspace,
  `~/workspace/goals/smartbuy-final-real-data-completion/files/`),
  one at a time, owner SQL. This policy does not restate the order.
  077 only after orphan resolution + the in-file gate (SV-18).
- 3.2 After each file: M-0 re-query, and the file's pre-condition query.
  Acceptance: §7.3 item 5 evidenced for every file applied.

**Phase 4 — Auth and platform hardening.**
- 4.1 M-12 recovery-session proof + current-password/step-up auth
  (SV-10); H-6 service-layer admin re-check (SV-11, 20+ files — needs
  the public/admin split decision first); remove/verify the direct-auth
  fallback (SV-13); MFA for admin/owner first (SV-37); password
  strength + breached-password screening (SV-38); global sign-out +
  admin session revoke (SV-41); re-auth before account deletion
  (SV-40); CSRF browser marker (SV-39).
- 4.2 Upstash confirmation + fail-closed auth rate limiting (SV-35); AI
  quota on the 4 missing routes + anonymous daily cap (SV-24); HF
  budget refund on 401/403 (SV-53); eBay fail-closed for server callers
  (SV-25); dollar-cap design as a pre-condition for any paid provider
  (SV-52).
- 4.3 Currency-aware cheapest-price comparison (SV-14); price_history
  re-record rule (SV-16); seed idempotency (SV-43); DLQ durability +
  replay (SV-47); queue decision — durable table vs Redis+BullMQ
  (SV-46); cron row-claiming (SV-20); missed-window flagging (SV-22);
  uniform CRON_SECRET failure contract (SV-49); predictions/outcomes
  fate decision (SV-58).
  Acceptance: auth audit §16 live checks pass; the audit-log tamper
  check (017) passes.

**Phase 5 — Survival Controller role and Survival System v1.0 build-out
(after Phases 1–3).**
- 5.1 Adopt the incident-response procedure + confirm contacts/mailbox +
  tabletop walkthrough of playbook 4.2 (SV-55).
- 5.2 Design and create the Survival Controller role (§2.2): new role +
  narrow permission set + audit trail; define agent identity and scoped
  tokens (D-7). Only then do §5.2's "Automatic" entries become real.
- 5.3 Implement YELLOW degraded mode fully (§4) and the mechanism
  that declares a state (code + endpoint + audit write); build ORANGE
  kill-switches (after confirming none exist); define RED/BLUE runbooks
  and rehearse a rollback; external log sink + log-based alerts
  (SV-54); PostHog receipt proof (SV-31).
- 5.4 First full survival rehearsal: declare YELLOW, run a tabletop
  RED, restore in BLUE, return to GREEN — with the evidence in §7.3.
  Acceptance: the rehearsal record exists and the owner signs it off.

## 9. Policy governance

- **Versioning.** This is v1.1 DRAFT. A change to this policy needs owner
  approval (§3 A19) and is recorded below with a date and a one-line
  reason. The change log is the authority for which version is current.
- **Review cadence.** Review after every SEV-1 or SEV-2 incident, and at
  least once per quarter (proposed). A review asks: did any actor act
  without clear authority? Did any automatic action misfire? Is any
  role still unfilled? The review's outcome is recorded in §10.
- **Precedence.** This policy governs **authority**. The
  incident-response draft governs **procedure** under it. Where they
  disagree about who may authorise what, the stricter rule wins until
  the owner resolves it in §10. Where they disagree about how to do
  something, the technical document governs.
- **The policy cannot authorise itself.** Adopting this policy grants no
  action. Every action still needs its §3 approval at the time.
- **Code citations.** Every code citation in this policy (file +
  line) is re-verified at every review, because line numbers drift
  with every edit. A citation that cannot be verified is removed, not
  left stale.
- **Change log.**
  - 25 Nov 2026 — v1.0 DRAFT created (read-only documentation mission).
    Not adopted. Received a FAIL security review (Task 2, 21 findings
    AP-01–AP-21).
  - 25 Nov 2026 — v1.1 DRAFT created (revision mission, AP-01–AP-21).
    Not adopted. Awaiting owner review and re-review. See §11 for
    every finding and its correction.

## 10. Decision log — for the owner to complete

Fill in each row when the decision is made. A blank row is an open
decision, not an approval.

| # | Decision | Owner's decision | Date (PKT) | Notes |
|---|---|---|---|---|
| D-1 | Adopt Authority & Owner Approval Policy v1.1 as written, amend it, or reject it? | _open_ | | |
| D-2 | Name a Break-Glass Designee (§6.3), or explicitly record "none"? If named: name, contact, scope, expiry. | _open_ | | Today: none named. |
| D-3 | Owner-unavailable windows, contact channels, and night-hours rule (§6.2): which windows per severity, which channels, and what night-hours rule? Until this row is complete, §6 is inoperative. | _open_ | | |
| D-4 | Emergency powers (§6.5): none are in force. Which powers, if any, should be designed with a scoped mechanism? (Each separately, only after its mechanism exists.) E5 is removed — secret rotation is owner-only, never delegable. | _open_ | | |
| D-5 | Ops alert channel + fallback channel (§5, Phase 1.3): primary channel, fallback channel, and monthly re-test — UptimeRobot email + Resend, or another arrangement? | _open_ | | |
| D-6 | Emergency powers expiry (§6.7): 24h as proposed, or a different window? | _open_ | | |
| D-7 | Create the Survival Controller role + agent identity/scoped tokens (§2.2, Phase 5.2)? | _open_ | | Requires code + migration + audit trail. |
| D-8 | Audit-log retention: 24 months as proposed, or a different window? Decided after the 017 tamper check passes. `error_log` retention when 048 is applied? | _open_ | | |
| D-9 | RPO/RTO targets + backup path: Supabase Pro ($25/mo, PITR) vs manual `pg_dump`? | _open_ | | Current: RPO/RTO "Unproven". |
| D-10 | Public/admin split decision (needed before the H-6 service-layer re-check, SV-11)? | _open_ | | Blast radius 20+ files. |
| D-11 | Policy review cadence (§9): quarterly as proposed, or different? | _open_ | | |
| D-12 | High-risk approval confirmation (§3.1): which second channel or re-authentication method confirms high-risk approvals — or "none", in which case high-risk actions wait where identity cannot be reliably verified? | _open_ | | |
| D-13 | Dashboard two-factor authentication (§7.2): confirmed on GitHub, Supabase, Vercel, and Google, with recovery codes stored offline? | _open_ | | |
| D-14 | Succession (§6.9): successor named (or "none"), and sealed offline account-recovery pack in place? | _open_ | | |
| D-15 | Agent linked accounts (§2.3): which accounts the agent may read, and for what tasks? | _open_ | | |

## 11. Revision history — v1.0 → v1.1 (Task 2 review, AP-01–AP-21)

v1.0 (25 Nov 2026) received a FAIL security review (Task 2,
`~/workspace/AUTHORITY_POLICY_SECURITY_REVIEW_2026-11-25.md`, 21
findings). v1.1 addresses every finding. No owner decision was recorded
on the owner's behalf: every decision row below and in §10 remains
_open_.

| Finding | Correction in v1.1 |
|---|---|
| AP-01 (CRITICAL) — A11 vs E5 contradiction on secret rotation | E5 deleted. Secret rotation is owner-only, never delegable (A11); §5.4's exception clause removed; "rotating any secret" added to §6.6 prohibitions. |
| AP-02 (CRITICAL) — Designee has no authentication or scoping mechanism | §6.5 rewritten: the allowlist is empty; E1–E4 marked NOT IMPLEMENTED (no scoped credential exists); password sharing and shared dashboard credentials expressly forbidden; a power may be added only with a designed, tested, scoped mechanism approved in §10 (D-4). Stated plainly: no designee currently has emergency authority. |
| AP-03 (HIGH) — Controller audit deadlock | §2.2(b) rewritten: display/alert actions may proceed on audit failure with incident-record + Vercel stdout fallback and a separate audit-failure alarm; data-writing actions stay blocked. Controller triggers must not depend on a single Auth check (degrade to the shallow health signal, SV-01). §5.3 condition 4 and §7.1 rule 1 carry the same fallback. |
| AP-04 (HIGH) — Push = deploy, A4/A5 separation illusory | A4 merged: a push to `main` IS the deploy approval (Vercel auto-deploys, README.md:10, 52). A5 kept as an explicit "merged into A4" row so the numbering of A6–A23 does not shift. §2.1 wording updated. No deployment setting was changed. |
| AP-05 (HIGH) — "Live approval" undefined | New §3.1: scope stated, scope restated, 24-hour or state-change expiry, dashboard actions recorded in §10 within 24 hours. Glossary entry updated to point to §3.1. |
| AP-06 (HIGH) — Session-hijack chain undermines approvals | §3.1 item 5: residual risk documented (SV-10/SV-12/SV-41); high-risk approvals need a second channel (D-12) or a fresh re-authenticated session; a second channel is explicitly NOT claimed to prove identity; where identity cannot be reliably verified the action stays blocked. |
| AP-07 (HIGH) — P1/P2 triggers unobservable | P1 rewritten on endpoint response bodies (`skipped: true, reason: 'guard-error'`), because guard-errors write no run row; P2 fires on `overdue` OR `no-runs-recorded` >12h; P1's "stop scheduling" clause deleted (the app cannot stop cron-job.org); `no-runs-recorded` added to §4 YELLOW entry criteria. |
| AP-08 (HIGH) — Alert channel single point of failure | §5.3 condition 6 given failure semantics (`notified: false` + escalation to the fallback channel); fallback channel required and named in §10 (D-5); both channels re-tested monthly (§7.3 item 12, §8 Phases 0.3/1.3). One email channel is no longer assumed sufficient. |
| AP-09 (MEDIUM) — 2h/8h windows unjustified | §6.2 rewritten: the numbers are removed; windows are NOT SET; the owner sets windows, contact channels, and a night-hours rule in §10 (D-3); until D-3 is complete §6 is inoperative. |
| AP-10 (MEDIUM) — YELLOW "may be automatic" ungated | §4 Common rules: no state entry is automatic unless §5.3's six conditions hold. All five states labelled NOT IMPLEMENTED; the state-declaration mechanism (code + endpoint + audit write) added to §8 Phase 5.3. |
| AP-11 (MEDIUM) — A7 partial migration order, plan unnamed | A7 and §8 Phase 3.1 now point to `migration-plan-m0-confirmed.md` (goal workspace) and do not restate the order. |
| AP-12 (MEDIUM) — A23 demands a helper the owner does not need | A23 actor is now "Owner, alone or with a named Helper"; a helper, if used, must still be named in §10 before acting. |
| AP-13 (MEDIUM) — P2/P3 unbounded | P2: suppression capped at 24 hours, then escalation + re-enable with a staleness label. P3: pause only on confirmed DB-down (two consecutive failed DB probes, never the auth-probe artifact), auto-resume on recovery, page on pause and resume. |
| AP-14 (MEDIUM) — No dashboard 2FA | §7.2: 2FA/passkeys on GitHub, Supabase, Vercel, and Google is a precondition for adoption (D-13, §8 Phase 0.5), with recovery codes stored offline. |
| AP-15 (MEDIUM) — No rotation schedule | §7.2: `CRON_SECRET` and webhook secrets rotate at least every 12 months, after any helper task that used them, after any suspected exposure, and after any designee appointment ends; each rotation recorded in §10 (date + name, never the value). |
| AP-16 (MEDIUM) — No succession plan | New §6.9: successor named or "none" (D-14); sealed offline account-recovery pack; authority begins only on the stated condition; reviewed at every policy review. |
| AP-17 (MEDIUM) — Agent read scope too broad | §2.3: read-minimisation rule (read only what the task names, say what was read, never open/quote credential, reset-link, or financial messages unless the task requires that message); sign-in codes only via the runtime's protected one-time-code flow; linked accounts recorded in §10 (D-15). |
| AP-18 (MEDIUM) — Phone-only SQL risk | A7 and A8: before running a migration or rollback statement, the owner confirms file name, version string, and SHA-256 in chat; the agent states the expected M-0 result before the apply. |
| AP-19 (LOW) — Wrong counts and citations | "Called from 19 files" corrected to 18 files (plus its definition) in §7.1 and Appendix A. Citations corrected: `lib/admin-role.ts:91` (was 103-124) and `lib/admin-role.ts:187` (was 172-213). §9: code citations re-verified at every review. |
| AP-20 (LOW) — Indefinite audit retention | §7.1 rule 4: proposed 24-month window (D-8); IPs retained only as long as their row; the window is decided after the 017 tamper check passes. |
| AP-21 (LOW) — Runtime approval layer unnamed | §2.3: new "Confirmation gate" paragraph naming the runtime's permission/approval cards as a confirmation gate (not an enforcement layer — the cards ask the owner before a sensitive action runs and record the decision, but do not verify §3.1 scope statements or enforce §3.1 expiry); the gate must remain enabled; disabling it is an A19 owner decision. |

Structural changes in v1.1 (not findings): new §3.1 (approval form and
identity); new §6.9 (succession); new decision rows D-12–D-15;
A5 retained as an explicit "merged into A4" row so A6–A23 keep their
numbers. Everything else — the eight principles, the fail-closed
defaults, the six automatic-action conditions, the never-automatic list,
the hard prohibitions, and the decision-log structure — is unchanged.

## Appendix A — Completed work this policy builds on

(Inventory from the project documentation inspected 25 Nov 2026. Live
HEAD is `aa501900`; the local branch holds 25 unpushed commits. Nothing
below is claimed as live unless it says so.)

- **Product build, Sections 8–25 + FINAL 100%** — built, pushed, and
  live-rechecked PASS (10–18 Nov 2026): Best Buy client, 10 Future AI
  Tools, Master Integration, Post-Integration Verification, Retailers
  Delta, Impact tag, Amazon tag (`shahjahanaibu-20`) + disclosure,
  forecast time-bomb fix. Live site serves 10 products; prices last
  recorded 2026-11-02 (stale).
- **CJ Affiliate onboarding, Phases 1–7** — DHGate approved 21 Nov
  (program 3992613); B&H Photo pending manual review (7873011); importer
  + GraphQL client built and pushed 22 Nov (HEAD `bd194299`). Feed
  exports running daily; 0 rows imported (gates: `CJ_PSA_APPROVED=false`,
  `is_public_live=false`; SFTP download blocked at runtime egress).
- **Phase 1D Lighthouse fix** — cause solved, pushed 22 Nov (HEAD
  `cf10e9a6`), recheck PASS.
- **PostHog 5-event analytics** — implemented and pushed 22 Nov (HEAD
  `aa501900`), live recheck 5/5 PASS; event delivery unproven (needs
  owner dashboard check).
- **Products & Data Phases 1–3, Phase 4, Phase 5, 5.1–5.6** — built and
  gated green locally; **local only, never pushed**.
- **Audits (all read-only unless stated)** — Complete audit (168
  findings, NOT READY); Master reconciliation (141 rows); Phase 0/0.1
  live-DB reconciliation (M-0 ledger: 25 live versions; 42 remain);
  merchant orphan investigations 1–5 (20 orphan `merchant_products`
  rows; no live FK; draft 077 with a defective Step 2 gate);
  Production Repair Phase 1 (plan + owner queries) and Phase 2 (code,
  local only); Backup guide V3.1 (current) + G1 execution handoff;
  Authentication audit (44 findings, CONDITIONAL PASS, gate green);
  Phase A production safety (STOP — backup evidence missing); Survival
  System Task 1 (62 findings, NOT READY).
- **Repo facts** — 75 migration files, 202 API routes, Next.js 13.5.9,
  Supabase project `inejitcvexpghejhuuko` (verified live 25 Nov 2026).
  Admin guard: `requireAdmin` + `roles.permissions` JSONB (`'*'` /
  `'admin:access'`), fail-closed. Audit trail: `recordAdminAction` →
  `admin_audit_logs` (18 callers, plus its definition). Cron auth: `CRON_SECRET`, minimum
  32 characters, timing-safe, 6 endpoints.

## Appendix B — Open findings and blockers this policy does not close

- **Survival Task 1:** 4 CRITICAL (SV-01 middleware unguarded
  `getUser()`; SV-02 refresh stopped + invisible; SV-03 no live price
  source; SV-04 no backup/restore) and 28 HIGH open. Verdict NOT READY.
- **Auth audit:** CONDITIONAL PASS locally; production approval needs
  §16 dashboard/live checks. Open: H-6 service-layer admin re-check
  (SV-11), M-12 recovery-session gating (SV-10).
- **Phase A:** STOP — OWNER ACTION REQUIRED. Migration 040 BLOCKED:
  backup evidence missing.
- **G1 backup + restore:** scope approved 24 Nov 2026; execution NOT
  started. Blockers: (a) no helper named; (b) database password
  forgotten (reset-only); (c) owner to upgrade their PC RAM before
  running it on their own PC (25 Nov 2026).
- **Catalogue:** 11 products (10 catalog + 1 sample row), 0 verified,
  prices stale since 2026-11-02; 40 `merchant_products` rows, 20
  orphans; demo deals expire Mon 30 Nov 2026 14:47 PKT (decision due
  27 Nov; execution waits for G1, then a separate REMOVE approval).
- **Platforms:** Amazon tag live (US-only); eBay keys set but no
  EPN/Growth Check or live listing; Best Buy client with no key;
  Walmart code-only; Impact.com partially activated (identity, bank,
  tax, email change outstanding); Awin rejected at application and
  appeal — closed.
- **This policy itself:** v1.1 DRAFT, unadopted. v1.0 received a FAIL
  security review (Task 2, 25 Nov 2026, 21 findings AP-01–AP-21);
  v1.1 addresses all 21 (see §11) and awaits owner review and
  re-review. The Survival Controller role, agent identity, automatic
  protective actions, and emergency powers do not exist until the owner
  adopts them and the code is built. Until then, every protective
  action is a proposal.

## Appendix C — Glossary

- **Owner** — Shah Jahan Indher, sole operator and final authority.
- **Admin** — a user whose `roles` row is `name = 'admin'` with
  permissions `'*'` or `'admin:access'`; the only admin role in code.
- **Survival Controller** — proposed role for pre-authorised protective
  actions; does not exist today.
- **AI Development Agent (Muse)** — the owner's AI assistant; no
  machine identity or scoped tokens today.
- **Automation Systems** — cron-job.org, UptimeRobot, GitHub Actions,
  Vercel, Supabase Edge Functions, and the in-app check runner.
- **Developer / Helper** — a human named in writing for one task and
  one time window.
- **Break-Glass Designee** — a human named in writing to use §6
  emergency powers when the owner is unreachable; none named today.
- **G1** — the backup + isolated restore gate: dated `pg_dump`, scope
  proof, throwaway restore, and selective-restore proof, evidenced by
  E1–E8.
- **M-0** — the migration-ledger query: `SELECT version FROM
  supabase_migrations.schema_migrations ORDER BY version;`.
- **SEV-1–SEV-4** — incident severities from `docs/incident-response.md`
  §1.
- **Fail closed / fail open** — fail closed stops on uncertainty; fail
  open proceeds. This policy requires fail closed for authority.
- **Live approval** — a specific go-ahead from the owner for that exact
  action at that time, in the form §3.1 requires (scope stated,
  restated by the agent, unexpired). A blanket brief is never a live
  approval.

---

*End of policy v1.1 DRAFT. No role was created, no permission was granted,
no code was changed, no setting was modified, and no data was touched in
writing this document. It awaits owner review and adoption (§10, D-1).*
