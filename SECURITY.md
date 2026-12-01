# Security Policy — SmartBuy AI

## Reporting a vulnerability

If you find a security issue in SmartBuy AI, **do not open a public
issue**. Email the project owner with a description of the issue,
the affected URL or file, and steps to reproduce if you have them.
The owner will acknowledge the report and work on a fix; please
allow a reasonable time for a fix before any public disclosure.

## Supported versions

Only the code on the `main` branch (the live Vercel deployment) is
supported. Older commits are history, not supported releases.

## What is already in place

- **Dependency updates:** `.github/dependabot.yml` opens weekly
  pull requests for npm and GitHub Actions updates. Dependabot PRs
  are reviewed by hand and still go through the verification gate
  (`tsc` + full vitest suite + production build) before landing.
- **Code scanning:** `.github/workflows/code-scanning.yml` runs
  CodeQL (`javascript-typescript`, `security-and-quality` queries)
  on pushes to `main`, pull requests, and weekly. Findings surface
  in the repo's Security tab.
- **Server-side enforcement:** sensitive writes are gated by
  Supabase Row Level Security and admin-only policies, and the
  audit log is append-only (see `supabase/migrations/` 017 and
  the RLS classification in `supabase/RLS_ZERO_POLICY_CLASSIFICATION.md`).
- **Outbound fetch safety:** user-supplied URLs are validated
  against a DNS/private-IP SSRF guard before being fetched
  (`lib/ssrf-guard.ts`).

## Owner-gated setup (repo settings, not code)

These two settings can only be enabled by the repository owner in
**Settings → Code security** — no file in this repo can turn them
on:

1. **Dependabot alerts + Dependabot security updates** — without
   these, Dependabot opens version-update PRs but does not alert
   on known vulnerabilities.
2. **Code scanning** — until enabled, the CodeQL workflow file
   exists but is inert.

## What this project will never do

- Never run a security tool that requires a paid plan, a secret,
  or a purchase — free tiers only.
- Never accept a vulnerability report that asks for a credential,
  a payment, or access to a production account as a condition of
  disclosure.
