/**
 * Currency Converter — /tools/currency-converter (Section 13).
 *
 * Convert an arbitrary amount between any two of the 51 supported
 * currencies (e.g. $999 → PKR). The FX table already powers region
 * prices, but no page ever converted an amount — this is that page.
 *
 * Server component, no JavaScript needed: the form submits as a
 * plain GET to this same page (?amount=…&from=…&to=…), so the
 * result URL is shareable. Conversion uses the LIVE daily FX
 * feed (services/fx-rates.ts, open.er-api.com, no key) when it
 * is reachable, with the approximate static table as fallback
 * (Cycle 4, M-59).
 *
 * Honesty: the feed publishes DAILY rates, never real-time
 * trading rates. Every result is labelled "≈" with either the
 * feed's update date ("Live daily rate as of …") or the static
 * review date (2026-11-01/02), and the page never claims a
 * real-time rate.
 */

import { cookies } from 'next/headers';
import { resolveDetectedLanguage } from '@/lib/i18n-server';
import { isSupportedLanguage, getRegionByCountry, type Language } from '@/lib/region';
import { tFor } from '@/lib/i18n';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeftRight } from 'lucide-react';
import { SiteHeader } from '@/components/layout/site-header';
import { SiteFooter } from '@/components/layout/site-footer';
import { Button } from '@/components/ui/button';
import { ShareButtons } from '@/components/products/share-buttons';
import { SaveCalculationButton } from '@/components/tools/save-calculation-button';
import { appConfig } from '@/lib/config/app';
import { PageJsonLd } from '@/components/seo/page-json-ld';
import {
  convertCurrency,
  convertCurrencyWithRates,
  formatConvertedAmount,
  liveRatesNote,
  parseConverterParams,
  RATES_NOTE,
  SUPPORTED_CURRENCIES,
} from '@/lib/currency-converter';
import { getFxRates } from '@/services/fx-rates';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Currency Converter',
  description:
    'Convert any amount between 51 currencies — for example $999 to PKR. Live daily rate when available, otherwise approximate static rates (reviewed 2026-11-01/02).',
  alternates: {
    canonical: `${appConfig.url}/tools/currency-converter`,
  },
  openGraph: {
    title: 'Currency Converter — SmartBuy AI',
    description:
      'Convert any amount between 51 currencies — for example $999 to PKR. Live daily rate when available, otherwise approximate static rates (reviewed 2026-11-01/02).',
    url: `${appConfig.url}/tools/currency-converter`,
    type: 'website',
  },
  twitter: {
    card: 'summary',
    title: 'Currency Converter — SmartBuy AI',
    description:
      'Convert any amount between 51 currencies — for example $999 to PKR. Live daily rate when available, otherwise approximate static rates (reviewed 2026-11-01/02).',
  },
};

interface CurrencyConverterProps {
  searchParams: {
    amount?: string | string[];
    from?: string | string[];
    to?: string | string[];
  };
}

/**
 * Section 15 (C3): the server reads the same sb-language cookie the
 * root layout and homepage use for dir/lang — a first-visit language
 * switch via localStorage takes effect on the next load.
 */
function toolLanguage(): Language {
  const saved = cookies().get('sb-language')?.value ?? null;
  if (saved && isSupportedLanguage(saved)) return saved;
  // Phase 5.5 Task C (i18n Option A, first-paint decision A1): no saved
  // choice — fall back to the server-detected language (geo country,
  // then Accept-Language) so this page agrees with the root layout
  // instead of rendering English under a translated header.
  return resolveDetectedLanguage();
}

export default async function CurrencyConverterPage({ searchParams }: CurrencyConverterProps) {
  const language = toolLanguage();
  // Cycle 5 (M-82): default the conversion pair to the visitor's
  // region currency (sb-country cookie, set by middleware geo
  // detection or the Country Switcher) — a Pakistan visitor
  // converts FROM PKR (to USD) by default instead of USD-first.
  // No cookie / unknown country keeps the old USD → PKR default.
  // Explicit ?from=/ ?to= always win over these defaults.
  const regionCurrency =
    getRegionByCountry(cookies().get('sb-country')?.value ?? '')?.currency ?? 'USD';
  const { amount, from, to, amountError } = parseConverterParams(searchParams, {
    from: regionCurrency,
    to: regionCurrency === 'USD' ? 'PKR' : 'USD',
  });
  // Cycle 4 (M-59) — live daily FX when the feed answers, static
  // fallback otherwise (getFxRates never throws: an unreachable
  // feed returns the static set with source 'static').
  const fx = await getFxRates();
  const result =
    amount !== null
      ? fx.source === 'live'
        ? convertCurrencyWithRates(amount, from, to, fx)
        : convertCurrency(amount, from, to)
      : null;
  const hasQuery = amount !== null;

  return (
    <div className="flex min-h-screen flex-col">
      <SiteHeader />
      {/* Section 16, item 17: WebPage + BreadcrumbList
          (Home → AI tools → this tool). */}
      <PageJsonLd
        name="Currency Converter"
        description="Convert any amount between 51 currencies — for example $999 to PKR. Live daily rate when available, otherwise approximate static rates (reviewed 2026-11-01/02)."
        path="/tools/currency-converter"
        crumbs={[
          { name: 'Home', path: '/' },
          { name: 'AI tools', path: '/tools' },
          { name: 'Currency Converter' },
        ]}
      />
      <main className="container mx-auto flex-1 px-4 py-12">
        <div className="mx-auto max-w-2xl">
          <h1 className="flex items-center gap-2 text-3xl font-bold">
            <ArrowLeftRight className="h-7 w-7 text-blue-600" /> {tFor(language, 'toolHeadingCurrencyConverter')}
          </h1>
          <p className="mt-2 text-muted-foreground">
            Convert any amount between 51 currencies — handy when a
            price is listed in one currency and you think in another.
            {/* The rate note matches the rates actually in use:
                the live daily note (with the feed's update date)
                when the feed answered, the static review date
                (2026-11-01/02) otherwise — the same conditional
                the result line below uses. Never a real-time
                claim either way. */}
            {fx.source === 'live' ? liveRatesNote(fx.fetchedAt) : RATES_NOTE}
          </p>

          <form
            method="get"
            action="/tools/currency-converter"
            className="mt-8 rounded-lg border p-6"
          >
            <div className="grid gap-4 sm:grid-cols-3">
              <div>
                <label htmlFor="amount" className="text-sm font-medium">
                  Amount
                </label>
                <input
                  id="amount"
                  name="amount"
                  type="number"
                  min="0.01"
                  step="0.01"
                  inputMode="decimal"
                  placeholder="e.g. 999"
                  defaultValue={amount !== null ? String(amount) : ''}
                  className="mt-1 min-h-[44px] w-full rounded-md border bg-background px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label htmlFor="from" className="text-sm font-medium">
                  From
                </label>
                <select
                  id="from"
                  name="from"
                  defaultValue={from}
                  className="mt-1 min-h-[44px] w-full rounded-md border bg-background px-3 py-2 text-sm"
                >
                  {SUPPORTED_CURRENCIES.map((code) => (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="to" className="text-sm font-medium">
                  To
                </label>
                <select
                  id="to"
                  name="to"
                  defaultValue={to}
                  className="mt-1 min-h-[44px] w-full rounded-md border bg-background px-3 py-2 text-sm"
                >
                  {SUPPORTED_CURRENCIES.map((code) => (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            {amountError && (
              <p className="mt-3 text-sm font-medium text-red-600" role="alert">
                {amountError}
              </p>
            )}
            <Button type="submit" className="mt-4">
              Convert →
            </Button>
          </form>

          {result !== null && (
            <section className="mt-10" aria-live="polite">
              <h2 className="text-xl font-semibold">Result</h2>
              <p className="mt-3 text-3xl font-bold">
                ≈ {formatConvertedAmount(result.converted, result.to)}
              </p>
              <p className="mt-2 text-sm text-muted-foreground">
                {formatConvertedAmount(result.amount, result.from)} ≈{' '}
                {formatConvertedAmount(result.converted, result.to)} · 1{' '}
                {result.from} ≈ {result.rate.toLocaleString('en-US', { maximumFractionDigits: 6 })}{' '}
                {result.to}
                {result.from !== 'USD' && result.to !== 'USD'
                  ? ` · ≈ $${result.usdValue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} in between`
                  : ''}
              </p>
              <p className="mt-2 text-xs text-muted-foreground">
                {result.source === 'live' ? liveRatesNote(result.fetchedAt) : RATES_NOTE}
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <span className="text-sm text-muted-foreground">
                  Share this conversion:
                </span>
                <ShareButtons
                  title="Currency Converter — SmartBuy AI"
                  text={`${formatConvertedAmount(result.amount, result.from)} ≈ ${formatConvertedAmount(result.converted, result.to)} — SmartBuy AI`}
                />
              </div>
              {/* Section 16, #36 — save this calculation to the
                  account, or copy its shareable link. */}
              <div className="mt-4">
                <SaveCalculationButton
                  tool="currency-converter"
                  label={`${formatConvertedAmount(result.amount, result.from)} ≈ ${formatConvertedAmount(result.converted, result.to)}`}
                  params={{ amount: result.amount, from: result.from, to: result.to }}
                />
              </div>
            </section>
          )}

          {!hasQuery && (
            <p className="mt-8 text-sm text-muted-foreground">
              Tip: try{' '}
              <Link
                href="/tools/currency-converter?amount=999&from=USD&to=PKR"
                className="underline underline-offset-4"
              >
                $999 → PKR
              </Link>{' '}
              or{' '}
              <Link
                href="/tools/currency-converter?amount=500&from=EUR&to=GBP"
                className="underline underline-offset-4"
              >
                €500 → GBP
              </Link>
              .
            </p>
          )}
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
