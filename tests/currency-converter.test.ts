import { describe, expect, it } from 'vitest';
import {
  convertCurrency,
  convertCurrencyWithRates,
  formatConvertedAmount,
  isCurrencyCode,
  liveRatesNote,
  parseConverterParams,
  RATES_NOTE,
  SUPPORTED_CURRENCIES,
} from '@/lib/currency-converter';
import type { FxRateSet } from '@/services/fx-rates';

describe('convertCurrency', () => {
  it('covers 51 currencies, USD first', () => {
    expect(SUPPORTED_CURRENCIES).toHaveLength(51);
    expect(SUPPORTED_CURRENCIES[0]).toBe('USD');
    expect(SUPPORTED_CURRENCIES).toContain('PKR');
    expect(SUPPORTED_CURRENCIES).toContain('EUR');
    expect(SUPPORTED_CURRENCIES).toContain('JPY');
  });

  it('$999 → PKR uses the static ≈280 rate', () => {
    const result = convertCurrency(999, 'USD', 'PKR');
    expect(result).not.toBeNull();
    expect(result?.converted).toBe(279720);
    expect(result?.usdValue).toBe(999);
  });

  it('PKR → USD inverts the same rate', () => {
    const result = convertCurrency(28000, 'PKR', 'USD');
    expect(result?.converted).toBe(100);
  });

  it('EUR → GBP goes via USD (1 EUR ≈ $1.08, 1 GBP ≈ $1.27)', () => {
    const result = convertCurrency(100, 'EUR', 'GBP');
    expect(result?.converted).toBeCloseTo(85.04, 2);
    expect(result?.usdValue).toBe(108);
  });

  it('same currency returns the amount unchanged', () => {
    expect(convertCurrency(50, 'PKR', 'PKR')?.converted).toBe(50);
  });

  it('rejects non-positive amounts and unknown codes', () => {
    expect(convertCurrency(0, 'USD', 'PKR')).toBeNull();
    expect(convertCurrency(-5, 'USD', 'PKR')).toBeNull();
    expect(convertCurrency(10, 'XXX' as never, 'PKR')).toBeNull();
  });

  it('labels rates as approximate static rates, never live', () => {
    expect(RATES_NOTE).toMatch(/Approximate static rates/);
    expect(RATES_NOTE).toMatch(/2026-11-01\/02/);
    expect(RATES_NOTE).toMatch(/not live rates/);
  });
});

describe('isCurrencyCode + parseConverterParams', () => {
  it('accepts codes case-insensitively, rejects unknown ones', () => {
    expect(isCurrencyCode('pkr')).toBe(true);
    expect(isCurrencyCode('XXX')).toBe(false);
    expect(isCurrencyCode(null)).toBe(false);
  });

  it('parses ?amount=&from=&to=, defaulting to USD → PKR', () => {
    const parsed = parseConverterParams({ amount: '999', from: 'USD', to: 'PKR' });
    expect(parsed.amount).toBe(999);
    expect(parsed.from).toBe('USD');
    expect(parsed.to).toBe('PKR');
    expect(parsed.amountError).toBeNull();
  });

  it('defaults from/to when absent or unknown; invalid amount is reported', () => {
    const parsed = parseConverterParams({ amount: 'abc', from: 'XXX' });
    expect(parsed.amount).toBeNull();
    expect(parsed.amountError).toMatch(/not a valid amount/);
    expect(parsed.from).toBe('USD');
    expect(parsed.to).toBe('PKR');
  });
});

describe('formatConvertedAmount', () => {
  it('formats with the currency code', () => {
    expect(formatConvertedAmount(279720, 'PKR')).toContain('279,720');
    expect(formatConvertedAmount(100, 'USD')).toBe('$100.00');
  });
});

describe('convertCurrencyWithRates — live daily FX (M-59)', () => {
  const liveFx: FxRateSet = {
    base: 'USD',
    // Units per 1 USD: PKR 278.5, EUR 0.92, GBP 0.79.
    rates: { PKR: 278.5, EUR: 0.92, GBP: 0.79, USD: 1 },
    source: 'live',
    fetchedAt: '2026-11-23T00:00:00Z',
    provider: 'open.er-api.com',
  };

  it('$999 → PKR uses the live rate (999 × 278.5)', () => {
    const result = convertCurrencyWithRates(999, 'USD', 'PKR', liveFx);
    expect(result?.converted).toBe(278221.5);
    expect(result?.source).toBe('live');
    expect(result?.fetchedAt).toBe('2026-11-23T00:00:00Z');
    expect(result?.usdValue).toBe(999);
  });

  it('EUR → GBP goes via the live cross rate (0.79 / 0.92)', () => {
    const result = convertCurrencyWithRates(100, 'EUR', 'GBP', liveFx);
    expect(result?.converted).toBeCloseTo(85.87, 2);
    expect(result?.rate).toBeCloseTo(0.858696, 6);
    expect(result?.usdValue).toBeCloseTo(108.7, 2);
    expect(result?.source).toBe('live');
  });

  it('same currency returns the amount unchanged and still reports live', () => {
    const result = convertCurrencyWithRates(50, 'PKR', 'PKR', liveFx);
    expect(result?.converted).toBe(50);
    expect(result?.rate).toBe(1);
    expect(result?.source).toBe('live');
  });

  it('falls back to the static table when the live set has no rate for the pair', () => {
    const noPkr: FxRateSet = { ...liveFx, rates: { EUR: 0.92, GBP: 0.79 } };
    const result = convertCurrencyWithRates(999, 'USD', 'PKR', noPkr);
    expect(result?.converted).toBe(279720);
    expect(result?.source).toBe('static');
    expect(result?.fetchedAt).toBeNull();
  });

  it('falls back to the static table when the set is static', () => {
    const staticFx: FxRateSet = { ...liveFx, source: 'static', fetchedAt: null };
    const result = convertCurrencyWithRates(999, 'USD', 'PKR', staticFx);
    expect(result?.converted).toBe(279720);
    expect(result?.source).toBe('static');
  });

  it('rejects non-positive amounts and unknown codes', () => {
    expect(convertCurrencyWithRates(0, 'USD', 'PKR', liveFx)).toBeNull();
    expect(convertCurrencyWithRates(10, 'XXX' as never, 'PKR', liveFx)).toBeNull();
  });

  it('labels the live rate as daily, never real-time', () => {
    expect(liveRatesNote('2026-11-23T00:00:00Z')).toMatch(/Live daily rate as of/);
    expect(liveRatesNote('2026-11-23T00:00:00Z')).toMatch(/not real-time/);
    expect(liveRatesNote(null)).toMatch(/Live daily rate/);
  });
});
