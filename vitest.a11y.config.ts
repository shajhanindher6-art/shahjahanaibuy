import { defineConfig } from 'vitest/config';
import path from 'path';

/**
 * Runtime a11y gate (Section 15, C7) — local/pre-push only.
 *
 * The repo's main vitest config (vitest.config.ts) stays untouched:
 * environment `node`, include `tests/**\/*.test.ts`. This config
 * applies ONLY to tests/a11y-runtime.test.tsx, which needs a real
 * DOM (jsdom) for @testing-library/react + axe-core. Run it with:
 *
 *   npm run test:a11y
 *
 * CI wiring: .github/workflows/check-a11y.yml runs `npm run test:a11y`
 * on every PR and push to main. WEB-UI-ONLY — that workflow file can
 * never go through the GitHub push tool (403 on .github/workflows/*);
 * add it via the GitHub website. Until it is added there, this stays
 * a local/pre-push gate: run `npm run test:a11y` before pushing.
 *
 * Section 18, item 61: this config also runs
 * tests/section18-ux-jsdom.test.tsx (component renders +
 * interactions for the UX items — same jsdom environment, same
 * mocks as the a11y suite).
 *
 * Section 19, Phase 3: this config also runs
 * tests/section19-phase3-best-time-to-buy.test.tsx (the
 * best-time-to-buy component render tests — exact-date removal
 * and the Track Price / Compare Alternatives cards).
 *
 * Section 19 resume (§12 #18, #73): this config also runs
 * tests/buying-considerations.test.tsx (the "Before you buy"
 * component render) and tests/owner-error-log-list.test.tsx
 * (the owner error-log route filter) — same jsdom environment.
 *
 * Final 100% (W2-RESUME #2): this config also runs
 * tests/w2-label-honesty-render.test.tsx (the ProductCard
 * 5-state label render pin — F-P1-04).
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './'),
    },
  },
  // The repo tsconfig sets jsx: preserve (Next.js SWC handles JSX
  // in the app). esbuild would otherwise compile JSX to classic
  // React.createElement calls and every component would throw
  // "React is not defined" — force the automatic runtime here.
  esbuild: { jsx: 'automatic' },
  test: {
    include: [
      'tests/a11y-runtime.test.tsx',
      'tests/section18-ux-jsdom.test.tsx',
      'tests/section19-phase3-best-time-to-buy.test.tsx',
      'tests/buying-considerations.test.tsx',
      'tests/owner-error-log-list.test.tsx',
      'tests/w2-label-honesty-render.test.tsx',
      'tests/phase4-keyboard-gallery-tabs.test.tsx',
      // Phase 5.5 Task C: i18n Option A provider first-paint +
      // switching tests (jsdom — the main suite is node-only).
      'tests/phase5-5-i18n-provider.test.tsx',
      // Task 10 (F4): sign-out error handling — the delete-account
      // card (audit gap D2) and the provider's signOut() contract
      // (jsdom — the main suite is node-only).
      'tests/auth-signout-f4.test.tsx',
      'tests/auth-provider-signout-f4.test.tsx',
      // Instant signup: the non-blocking email-verification reminder
      // and the provider's signInWithGoogle redirect handling
      // (jsdom — the main suite is node-only).
      'tests/auth-email-verification-reminder.test.tsx',
    ],
    setupFiles: ['./tests/setup.ts'],
    environment: 'jsdom',
  },
});
