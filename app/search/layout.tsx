/**
 * Metadata layout for /search (Section 13, Chunk E).
 *
 * This layout carries the bare /search landing page's metadata
 * (title, description, canonical, OG). The ?q= search-results
 * variant is noindexed by generateMetadata in app/search/page.tsx
 * — the layout cannot do that itself, because layout metadata is
 * static and only the page receives searchParams.
 * Brand suffix is "SmartBuy AI".
 */

import type { Metadata } from 'next';
import { appConfig } from '@/lib/config/app';

export const metadata: Metadata = {
  title: 'AI Product Search',
  description:
    'Search products in natural language \u2014 local-first retailer search with a global import tab. Real catalog prices only.',
  alternates: {
    canonical: `${appConfig.url}/search`,
  },
  openGraph: {
    title: 'AI Product Search \u2014 SmartBuy AI',
    description:
      'Search products in natural language \u2014 local-first retailer search with a global import tab. Real catalog prices only.',
    url: `${appConfig.url}/search`,
    type: 'website',
    locale: 'en_US',
  },
  twitter: {
    card: 'summary',
    title: 'AI Product Search \u2014 SmartBuy AI',
    description:
      'Search products in natural language \u2014 local-first retailer search with a global import tab. Real catalog prices only.',
  },
};

export default function SearchLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
