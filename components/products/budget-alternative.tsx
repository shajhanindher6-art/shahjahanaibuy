/**
 * Budget alternative card (Enterprise #12).
 *
 * Shown only when the product the shopper is viewing costs MORE
 * than their budget AND a real vector-matched alternative (cosine
 * similarity >= 0.95, real lowest price within budget) exists.
 * Renders nothing while loading, on error, when the product is
 * already within budget, or when no qualifying alternative exists
 * — an optional recommendation slot must never show a spinner, an
 * error banner, or a faked alternative.
 *
 * The similarity is shown as a percentage only because the
 * service guarantees >= 0.95 (services/alternative-recommender.ts
 * enforces the threshold server-side and the route never returns a
 * match below it). The component imports the type only — the
 * service module itself stays server-side (it pulls in the
 * Hugging Face helpers and env validation, which must never enter
 * the client bundle).
 *
 * H-06 Task 2 — the alternative's price is the FX-estimated USD
 * comparison ("≈", `priceEstimateUsd`), rendered with "≈" + its
 * provenance, under the per-currency original-price lines. The
 * within-budget check compares the estimate against the USD
 * budget; the route short-circuits ('within-budget') when the
 * source product's own estimate is already within budget, so this
 * component needs no source price at all and takes none.
 */

'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { ArrowRight, BadgePercent } from 'lucide-react';
import type { BudgetAlternative } from '@/services/alternative-recommender';
import {
  CURRENCY_NOT_RECORDED_LABEL,
  formatAmountInCurrency,
  fxEstimateLine,
} from '@/lib/cheapest-price';

interface BudgetAlternativeResponse {
  success: boolean;
  data?: {
    alternative: BudgetAlternative | null;
    reason: string;
    sourcePriceEstimateUsd: number | null;
    budgetUsd: number;
    note: string | null;
  };
}

export function BudgetAlternative({
  productSlug,
  budgetUsd,
}: {
  productSlug: string;
  budgetUsd: number;
}) {
  const [alternative, setAlternative] = useState<BudgetAlternative | null>(null);

  useEffect(() => {
    // No budget — the slot stays empty. No request is spent. The
    // over-budget gate lives server-side (the route returns
    // 'within-budget' when the source product's own FX estimate is
    // already within budget), so no source price is needed here.
    if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) return;
    let cancelled = false;
    fetch(
      `/api/v1/products/${encodeURIComponent(productSlug)}/budget-alternative?budget=${encodeURIComponent(budgetUsd)}`
    )
      .then((res) => (res.ok ? (res.json() as Promise<BudgetAlternativeResponse>) : null))
      .then((json) => {
        if (cancelled || !json?.success) return;
        const alt = json.data?.alternative ?? null;
        // The route enforces the 0.95 threshold server-side; only a
        // real match with a real FX-estimated price inside the
        // budget is shown.
        if (alt && Number.isFinite(alt.priceEstimateUsd) && alt.priceEstimateUsd <= budgetUsd) {
          setAlternative(alt);
        }
      })
      .catch(() => {
        // Optional slot: failures stay silent, never an error banner.
      });
    return () => {
      cancelled = true;
    };
  }, [productSlug, budgetUsd]);

  if (!alternative) return null;

  return (
    <Link
      href={`/products/${alternative.slug}`}
      className="glass-card block p-4 transition-all duration-300 hover:-translate-y-1 hover:shadow-xl"
    >
      <div className="flex items-center gap-2">
        <BadgePercent className="h-5 w-5 text-emerald-600" />
        <p className="text-sm font-semibold">Over budget? A close match within your budget</p>
      </div>
      <p className="mt-2 text-base font-medium">{alternative.name}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">
        {alternative.brand ? `${alternative.brand} · ` : ''}
        {Math.round(alternative.similarity * 100)}% vector match
      </p>
      <div className="mt-3 flex items-start justify-between gap-2">
        <span className="text-lg font-bold text-emerald-600">
          {alternative.cheapestByCurrency.map((entry) => {
            const estimate = fxEstimateLine(entry);
            return (
              <span key={entry.currencyCode} className="block">
                {formatAmountInCurrency(entry.price, entry.currencyCode)}
                {entry.currencyAssumed && (
                  <span className="ml-1 text-xs font-normal text-muted-foreground">
                    · {CURRENCY_NOT_RECORDED_LABEL}
                  </span>
                )}
                {estimate !== null && (
                  <span className="block text-xs font-normal text-muted-foreground">
                    {estimate} (FX estimate)
                  </span>
                )}
              </span>
            );
          })}
        </span>
        <span className="flex items-center gap-1 text-sm font-medium text-blue-600">
          View alternative <ArrowRight className="h-4 w-4" />
        </span>
      </div>
    </Link>
  );
}
