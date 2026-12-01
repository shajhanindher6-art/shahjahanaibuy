/** @type {import('next').NextConfig} */

// Sentry (error monitoring, Round 2 M3). The SDK is wired but dormant
// until the owner creates a free Sentry account and sets the DSN env
// vars in Vercel: with no org/project/auth token, the build plugin
// only injects the (DSN-guarded) config files and skips source-map
// upload with a warning — the build itself is unaffected.
// NOTE (Phase 5.5 Task B): this file is CommonJS by Next.js design,
// so `require` is the only import mechanism here — the disable
// below is intentional, not a missed fix. Converting the config to
// ESM (.mjs) is out of scope for the lint fix.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withSentryConfig } = require('@sentry/nextjs');

// NOTE: no static Content-Security-Policy header is set HERE —
// that is deliberate, not a gap. The CSP header IS set on every
// response by middleware.ts (lib/csp.ts `buildCsp`, nonce-based,
// tested in tests/csp.test.ts): a static header cannot carry the
// fresh per-request nonce, and adding one here would send TWO CSP
// headers, whose intersection could break the app. Do NOT add a
// CSP header to `securityHeaders` below.
// All other security headers stay here.
const securityHeaders = [
  {
    key: 'X-DNS-Prefetch-Control',
    value: 'on',
  },
  {
    key: 'X-Frame-Options',
    value: 'SAMEORIGIN',
  },
  {
    key: 'X-Content-Type-Options',
    value: 'nosniff',
  },
  {
    key: 'Referrer-Policy',
    value: 'strict-origin-when-cross-origin',
  },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=()',
  },
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=63072000; includeSubDomains; preload',
  },
];

const nextConfig = {
  // Section 18, item 76: ESLint used to be skipped at build
  // (`eslint: { ignoreDuringBuilds: true }`) and no workflow ran
  // `npm run lint`, so lint errors shipped silently — including
  // two conditional-hook bugs and 15 stale disable comments for a
  // rule that does not exist in this config. All 18 errors were
  // fixed (2026-11-12) and `npm run lint` now exits 0, so the
  // build runs lint again. Disable-comment count, not a warning
  // count (a disable suppresses its warning, so the two numbers
  // are not the same thing): grep on 24 Nov 2026 finds 11
  // @next/next/no-img-element disables — all remote merchant /
  // user-uploaded images next/image cannot serve, since
  // remotePatterns allows only Unsplash + Pexels — and 3
  // react-hooks/exhaustive-deps disables in the tree. The old
  // "16 warnings remain (10× no-img-element, 6× exhaustive-deps)"
  // was stale on both counts (13× / 3× before the press page's two
  // local icons moved to next/image, 11× / 3× after). Lint
  // warnings do not fail the build.
  images: {
    formats: ['image/avif', 'image/webp'],
    remotePatterns: [
      { protocol: 'https', hostname: 'images.unsplash.com' },
      { protocol: 'https', hostname: 'images.pexels.com' },
    ],
  },
  experimental: {
    // Section 16, #46: only lucide-react was covered. Each package
    // below is verified imported in the tree (grep, 12 Nov 2026) —
    // nothing is listed speculatively. Gains are small except
    // recharts (the chart library); the rest are single-import
    // barrel packages where the transform trims unused re-exports.
    // date-fns was checked and is NOT imported anywhere, so it is
    // deliberately absent from this list.
    optimizePackageImports: [
      'lucide-react',
      'recharts',
      'react-day-picker',
      'embla-carousel-react',
      'cmdk',
      'sonner',
      'vaul',
    ],
    serverComponentsExternalPackages: ['resend', 'web-push', 'stripe'],
  },
  // Section 12: the old /pricing -> /#pricing temporary redirect was
  // removed here — a real /pricing page now exists, and the redirect
  // would shadow it.
  // Cycle 4 (M-80) — explicit Cache-Control. Next.js applies
  // every matching rule in order, later rules overriding the
  // same header key, so the order below matters:
  //   1. `/(.*)`: security headers + `no-store` — the default
  //      for HTML pages and anything not matched below.
  //   2. `/_next/static/:path*`: hashed build assets, immutable
  //      for a year — the filename hash changes on every build,
  //      so a stale copy can never be served by mistake.
  //   3. `/api/:path*`: `no-store` — API responses are live data
  //      (prices, health, FX); a cached API response would serve
  //      stale prices as current.
  // CSP is still NOT set here (middleware sets the nonce-based
  // header per request — see the note above securityHeaders).
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          ...securityHeaders,
          {
            key: 'Cache-Control',
            value: 'no-store',
          },
        ],
      },
      {
        source: '/_next/static/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
      {
        source: '/api/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'no-store',
          },
        ],
      },
    ];
  },
};

module.exports = withSentryConfig(
  nextConfig,
  {
    // All three come from env when the owner wires Sentry; until then
    // they are undefined and the plugin skips upload (warning only).
    org: process.env.SENTRY_ORG,
    project: process.env.SENTRY_PROJECT,
    authToken: process.env.SENTRY_AUTH_TOKEN,
    silent: true,
  },
  {
    hideSourceMaps: true,
    disableLogger: true,
  }
);
