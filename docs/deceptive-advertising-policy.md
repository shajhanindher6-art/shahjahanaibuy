# Deceptive Advertising Policy — SmartBuy AI

**Date:** 23 November 2026 (overnight repair mission, Cycle 6 — finding M-109)
**Status:** DRAFT FOR OWNER ADOPTION — not yet adopted. The enforcement loop
in §4 already works (deal fact-check + same-day takedown); this document
states the rules that loop enforces. Until the owner adopts it, the draft
status at the top of this file stays, and no public page may present this
policy as adopted.
**Related:** `lib/fact-check.ts` (`DEAL_VERIFIED_MEANING`,
`DEAL_TAKEDOWN_POLICY`, `DECEPTIVE_ADVERTISING_POLICY_SUMMARY`),
`app/api/v1/fact-check/meaning/route.ts` (public text),
`app/admin/fact-check/page.tsx` (admin queue),
`docs/product-verification-policy.md` (what "verified" means for prices),
`app/methodology/page.tsx` (public methodology),
`app/editorial-policy/page.tsx` (claim-sourcing for articles).
**Not legal advice.** Questions about what the law requires in the owner's
jurisdiction (Pakistan) or in a shopper's jurisdiction are for a qualified
legal reviewer; this policy is SmartBuy's own conduct standard, and the
owner's legal review is a flagged open item (§7).

## 1. Scope

This policy covers every claim SmartBuy shows to shoppers:

- **Deals** (curated deals, community deals) — price, discount, and
  "Verified" badge.
- **Product pages** — prices, discount badges ("X% off"), availability,
  and "verified" labels.
- **AI-generated content** — price summaries, deal explanations, and any
  text that states a price, a discount, or a product fact.
- **Articles and editorial content** — every percentage, date, and claim
  (see also `app/editorial-policy/page.tsx`: claims must trace to
  verified data).

SmartBuy is not a retailer and never sells a product. A misleading claim
here means a shopper is misled about what a retailer charges — which is
exactly why the standard below is strict.

## 2. What counts as deceptive

Any of the following is deceptive, whether it was written by a person, an
import, or an AI summary. Intent does not matter; the shopper sees the
same wrong claim either way.

1. **False discount.** The listing price is higher than the compare-at
   ("was") price it claims to be discounted from. (Enforced in code:
   `runAutomatedChecks`, `discount_real` fails — `lib/fact-check.ts`.)
2. **Discount with no observed basis.** A discount percentage computed
   from a compare-at price that was never observed live (for example a
   seeded list price) and shown without labelling its basis. A percentage
   must trace to a real recorded price, or be labelled with its basis.
3. **Price mismatch.** The price shown is not the price the shopper is
   charged at checkout (difference over 1% on a real checkout sample).
   (Enforced: `price_match` fails.)
4. **"Verified" without evidence.** Calling a price, a deal, or a product
   "verified" when no real check confirmed it — including an AI surface
   calling a price "verified" while the underlying record is unverified.
   "Verified" has one published meaning (`DEAL_VERIFIED_MEANING`): a deal
   passed the automated checks AND a human reviewer approved it. Nothing
   else may carry the badge. Upvotes never verify anything.
5. **False low / fake sale pattern.** Presenting a price as a real low
   when recorded history shows it far above the recent lowest (over 25%
   above), or presenting an ordinary price as a limited-time sale.
   (Enforced: `discount_real` fails.)
6. **Fake urgency or scarcity.** Countdowns, "only X left", or "ending
   soon" claims with no real basis behind them.
7. **Misleading product claims.** Titles, descriptions, or AI summaries
   that state a product fact (specification, compatibility, included
   items, warranty) the evidence does not support, or that copy a
   retailer's claim SmartBuy has not checked.
8. **Hidden material facts.** Omitting something that would change the
   shopper's decision — for example that a price excludes taxes/shipping
   where the landed cost is materially higher, or that an offer is
   region-restricted.

**Basis-labelling rule.** Every percentage, "verified" label, and price
comparison shown to shoppers must be traceable to its evidence: the
recorded price, the checkout sample, or the fact-check that passed it.
A claim with no evidence behind it is not shown as a claim — it is shown
as unknown, or not shown at all.

## 3. What is NOT deceptive (so reviewers do not over-takedown)

- A price that is simply out of date, where the page honestly says when
  it was last checked and does not call it verified or live.
- A discount that is real but small, or a deal that is merely a bad deal
  (poor value is not deception; it fails curation, not this policy).
- An inconclusive check: thin history or no checkout sample means "not
  proven", not "deceptive" — the deal is not shown as Verified, and a
  human reviewer decides.
- A retailer Caution flag on its own: it fails the reliability check and
  blocks verification, but it is a signal about the retailer, not proof
  that a specific deal is deceptive.

## 4. Enforcement — the existing fact-check / takedown loop

The enforcement loop already exists and is not changed by this policy;
this policy states what it enforces.

1. **Automated checks** (`runAutomatedChecks` in `lib/fact-check.ts`):
   price-match (within 1%), discount-real (against compare-at and
   recorded history), history depth (≥5 points to judge), retailer
   reliability (Caution flag fails). A check with no input data is
   "inconclusive", never "passed".
2. **Human review** (`/admin/fact-check`): an admin approves, rejects, or
   takes a deal down. A takedown also deactivates the deal itself.
3. **Takedown SLA — same day.** A deal is taken down immediately when a
   check fails on real evidence or a reviewer finds the deal misleading
   (`DEAL_TAKEDOWN_POLICY`). Taken-down deals are removed from listings
   the same day and are not shown as deals again until they pass a fresh
   fact-check.
4. **No relisting without a fresh pass.** A taken-down deal returns only
   after a new fact-check passes on real observed prices — never on the
   strength of an appeal alone, and never because time has passed.

## 5. Reporting a misleading claim

Anyone — shopper, merchant, or reviewer — can report a claim they believe
is misleading:

- **Channel:** the contact page (`/contact`), which emails
  `support@smartbuy.ai` (`lib/config/app.ts`). There is no ticket system.
- **Honest limit:** whether that mailbox is monitored has NOT been
  verified, and the contact page promises no response time. A report is
  therefore not confirmed received until the owner confirms it. The owner
  confirming mailbox monitoring (and, if needed, a response-time target)
  is an open owner item (§7) — until then, this policy promises no
  response time for reports.
- **What to include:** the product/deal link, the claim as shown, and
  what the reporter observed instead (e.g. the retailer's checkout
  price). A report with no evidence is still logged; it is not acted on
  as a proven failure.
- **Review target (not a guarantee):** a report is reviewed by an admin
  the same working day it is confirmed received, and a confirmed
  misleading deal is taken down the same day under §4.3. The "same day"
  in §4 is the enforced takedown commitment once a failure is confirmed;
  the review target is a goal for a single-operator team, not a promised
  SLA.

## 6. Appeal path

A merchant or reporter who disagrees with a takedown (or with a refusal
to take a deal down) may appeal:

1. **Appeal** via the same channel (`/contact` → `support@smartbuy.ai`),
   stating which deal, what was decided, and what evidence supports the
   appeal (e.g. a live checkout price, a corrected compare-at price).
2. **Re-check, not re-argument.** An appeal is decided by a fresh
   fact-check run on real observed prices — not by who argues best. The
   admin records the decision and the reason as the review note on the
   fact-check entry, so the decision is visible to other admins.
3. **Outcomes:** appeal upheld → the deal is re-checked and, if it
   passes, may be re-listed; appeal rejected → the takedown stands and
   the reason is recorded. A rejected appeal may be re-raised once with
   new evidence; repeated appeals with no new evidence are closed
   without a new check.
4. **No appeal bypasses the check.** No deal returns to listings without
   passing a fresh fact-check, whatever the appeal says.

## 7. Open items (owner / qualified review)

- **Owner adoption:** adopt this text (or amend it) and remove the DRAFT
  status. Until adopted, the admin queue shows this policy as a draft.
- **Mailbox monitoring:** confirm `support@smartbuy.ai` is monitored and,
  if so, set a response-time target for reports and appeals; if not,
  name the channel that is.
- **Legal review:** a qualified legal reviewer to confirm the policy
  fits the owner's jurisdiction and any consumer-protection disclosure
  duties that apply to a price-comparison site. This policy does not
  claim to satisfy any specific law.
- **P0 copy re-verification (not done here):**
  `docs/product-verification-policy.md` records a P0 finding that AI
  surfaces called prices "verified" while the API said all 10 products
  were unverified, and that `/status` labelled Best Buy "live" and
  Amazon "configured" with no integration behind either. Whether those
  copy defects are fixed was NOT re-verified in this stream; it is
  flagged here so the finding is not treated as closed by this policy.
  Discount badges computed from an unobserved compare-at price remain a
  live misleading-claim risk until basis labelling (§2.2) is enforced on
  every badge.
- **Public page:** once adopted, publish a short public summary (this
  policy's §2 and §4–§6 in plain language) and link it from Terms and
  the footer legal section. No public page exists yet.
