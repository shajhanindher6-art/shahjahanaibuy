/**
 * Phase 5.5 Task C — i18n Option A: provider first paint + switching.
 *
 * Runs under the jsdom config (vitest.a11y.config.ts) — the main
 * suite is node-only. Proves the first-paint decision (A1: the
 * server decides) at the component level: with the server-loaded
 * dictionary seeded through initialDictionary, the FIRST client
 * render already shows the resolved language (no English flash),
 * server and client first renders agree, and a manual switch loads
 * the new locale chunk and re-renders.
 *
 * WS3 pattern: static imports + afterEach cleanup + registry reset.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { RegionProvider, useRegion } from '@/components/region/region-provider';
import {
  getDictionary,
  loadLocale,
  resetLoadedLocalesForTests,
  tFor,
} from '@/lib/i18n';

afterEach(() => {
  cleanup();
  resetLoadedLocalesForTests();
});

function BuyLabel() {
  const { language } = useRegion();
  return <span data-testid="buy-label">{tFor(language, 'buy')}</span>;
}

function SwitchToFrench() {
  const { setLanguage } = useRegion();
  return (
    <button type="button" onClick={() => setLanguage('fr')}>
      Switch to French
    </button>
  );
}

describe('provider first paint — server-resolved language, no flash', () => {
  it('first client render already shows the resolved language (German, not English)', async () => {
    const de = await loadLocale('de');
    render(
      <RegionProvider
        initialCountryCode="DE"
        initialLanguage="de"
        initialDictionary={de}
      >
        <BuyLabel />
      </RegionProvider>
    );
    // No effect or chunk load needed: the dictionary was seeded
    // during the first render, so this is already translated.
    expect(screen.getByTestId('buy-label').textContent).toBe('Kaufen');
    expect(document.documentElement.lang).toBe('de');
  });

  it('server and client first renders agree (no hydration mismatch)', async () => {
    const de = await loadLocale('de');
    const tree = (
      <RegionProvider
        initialCountryCode="DE"
        initialLanguage="de"
        initialDictionary={de}
      >
        <BuyLabel />
      </RegionProvider>
    );
    const serverHtml = renderToString(tree);
    expect(serverHtml).toContain('Kaufen');
    expect(serverHtml).not.toContain('>Buy<');
    const { container } = render(tree);
    expect(container.textContent).toContain('Kaufen');
  });

  it('without a seeded dictionary the first render falls back to English', () => {
    render(
      <RegionProvider initialCountryCode="DE" initialLanguage="de">
        <BuyLabel />
      </RegionProvider>
    );
    // The locale chunk has not arrived yet: English, not a crash —
    // and the provider's load effect then fetches the chunk.
    expect(screen.getByTestId('buy-label').textContent).toBe('Buy');
  });
});

describe('provider language switching', () => {
  it('loads the new locale chunk on switch and re-renders translated', async () => {
    const de = await loadLocale('de');
    render(
      <RegionProvider
        initialCountryCode="DE"
        initialLanguage="de"
        initialDictionary={de}
      >
        <BuyLabel />
        <SwitchToFrench />
      </RegionProvider>
    );
    expect(screen.getByTestId('buy-label').textContent).toBe('Kaufen');
    fireEvent.click(screen.getByText('Switch to French'));
    // The switch briefly shows the English fallback until the
    // French chunk arrives, then re-renders translated.
    await waitFor(() =>
      expect(screen.getByTestId('buy-label').textContent).not.toBe('Buy')
    );
    expect(screen.getByTestId('buy-label').textContent).toBe('Acheter');
    expect(screen.getByTestId('buy-label').textContent).toBe(
      getDictionary('fr').buy
    );
    expect(document.documentElement.lang).toBe('fr');
  });

  it('an invalid initial language falls back to English', () => {
    render(
      // @ts-expect-error — 'xx' is not a supported language; the
      // provider must still render English, never crash.
      <RegionProvider initialCountryCode="US" initialLanguage="xx">
        <BuyLabel />
      </RegionProvider>
    );
    expect(screen.getByTestId('buy-label').textContent).toBe('Buy');
  });
});
