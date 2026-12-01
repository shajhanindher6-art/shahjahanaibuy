/**
 * Overnight B2 — honesty copy fixes (24 Nov 2026).
 *
 * Source-level locks for the copy changed in this stream:
 * methodology demo-deal sentence, pricing FAQ / JSON-LD Stripe
 * branching, homepage tools counts + Stripe note, price-lock
 * feature label, footer links. No DB, no network.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

function readSource(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

describe('B2 — methodology demo deals', () => {
  // JSX wraps the sentence across source lines; collapse whitespace
  // so the wording pin matches the sentence as rendered.
  const text = readSource('app/methodology/page.tsx').replace(/\s+/g, ' ');

  it('states the six launch demo deals exist and when they expire', () => {
    expect(text).toContain('The six launch demo deals in the deals table are labelled demo and expire 30 November 2026.');
    expect(text).toContain('Community deals are never seeded and upvotes never verify a deal.');
  });

  it('no longer claims no seed or fake deals exist on the site', () => {
    expect(text).not.toContain('no seed or fake deals or votes exist on the site');
  });
});

describe('B2 — pricing FAQ branches on live Stripe state', () => {
  const text = readSource('app/pricing/page.tsx');

  it('builds the first FAQ answer from isStripeConfigured()', () => {
    expect(text).toContain('isStripeConfigured()');
    expect(text).toContain('Stripe is in test mode, so no paid plan can be bought today');
    expect(text).toContain('Stripe is not configured yet, so no paid plan can be bought today');
  });

  it('feeds the same conditional list to the rendered FAQ and the JSON-LD', () => {
    expect(text).toContain('buildFaqJsonLd(faqs)');
    expect(text).toContain('{ ...PRICING_FAQS[0], answer: firstFaqAnswer }');
  });

  it('metadata description no longer hardcodes test mode', () => {
    expect(text).not.toContain('Payments are not live yet — Stripe is in test mode.');
  });
});

describe('B2 — homepage tools counts and Stripe note', () => {
  const text = readSource('app/page.tsx');

  it('links to all 46 tools, not 16', () => {
    expect(text).toContain('Browse all 46 tools');
    expect(text).not.toContain('Browse all 16 tools');
  });

  it('sign-in list has nine tools and no Price-Drop Digest (guest mode)', () => {
    const block = text.slice(
      text.indexOf('const toolsNeedSignIn'),
      text.indexOf('];', text.indexOf('const toolsNeedSignIn')),
    );
    expect(block).not.toContain('/tools/price-drop-digest');
    expect(block).not.toContain('Price-Drop Digest');
    expect((block.match(/name: '/g) ?? []).length).toBe(9);
    expect(text).not.toContain('/tools/price-drop-digest');
  });

  it('intro states the true counts: three open, three new, nine sign-in', () => {
    expect(text).toContain('nine work on your own data, so they ask you to');
    expect(text).not.toContain('the rest work on your own data');
  });

  it('smart-home copy never claims the home reorders itself', () => {
    expect(text).toContain('Set reorder rules; you confirm every order — SmartBuy never orders by itself.');
    expect(text).not.toContain('Your home reorders itself');
  });

  it('list-optimizer preview says it saves to your account', () => {
    expect(text).toContain('Saves to your account.');
  });

  it('Stripe note branches on isStripeConfigured()', () => {
    expect(text).toContain('isStripeConfigured()');
    expect(text).toContain('Stripe is not configured yet, so no paid plan can be bought today and no free trial starts.');
    expect(text).not.toContain("Payments aren&apos;t live yet — Stripe is in test mode, so no paid plan can be bought");
  });
});

describe('B2 — price-lock feature label', () => {
  const text = readSource('components/pricing/tiers-section.tsx');

  it('labels the price-lock feature as starting once Stripe is configured', () => {
    expect(text).toContain("(starts once Stripe is configured)");
    expect(text).toContain('!priceLock.stripeConfigured');
  });
});

describe('B2 — footer links', () => {
  const text = readSource('components/layout/site-footer.tsx');

  it('links /editorial-policy in the legal group and /find', () => {
    expect(text).toContain("href: '/editorial-policy'");
    expect(text).toContain("href: '/find'");
  });

  it('leaves /owner unlinked', () => {
    expect(text).not.toContain("href: '/owner'");
  });
});

describe('B2 — tools hub currency-converter copy (M9)', () => {
  const hubText = readSource('app/tools/page.tsx');
  const toolText = readSource('app/tools/currency-converter/page.tsx');

  it('hub copy matches the tool page: live daily rate when available, static fallback otherwise', () => {
    expect(hubText).toContain(
      'Live daily rate when available, otherwise approximate static rates (reviewed 2026-11-01/02).',
    );
    // The tool page itself is the source of truth for this wording.
    expect(toolText).toContain(
      'Live daily rate when available, otherwise approximate static rates (reviewed 2026-11-01/02).',
    );
  });

  it('hub copy no longer claims "never a live rate"', () => {
    expect(hubText).not.toContain('never a live rate');
  });
});
