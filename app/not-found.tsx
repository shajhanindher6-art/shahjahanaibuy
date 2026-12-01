import type { Metadata } from 'next';
import { Sparkles } from 'lucide-react';
import { SiteHeader } from '@/components/layout/site-header';
import { SiteFooter } from '@/components/layout/site-footer';
import { NotFoundActions } from '@/components/not-found-actions';

/**
 * Friendly 404 (Section 4 item 6): what happened (this page does
 * not exist), why (it was moved, renamed, or the link was wrong),
 * and the next step (go back or go home).
 *
 * L-02 (SEO audit 2026-11-30): this file is a server component so
 * it can export metadata — a 'use client' file cannot. Without a
 * title export the page inherited the root layout's default title,
 * duplicating the home title. `title: 'Page not found'` renders
 * "Page not found | SmartBuy AI" via the layout's title template.
 *
 * L-07 (same audit): the 404 page used to be bare — one internal
 * link ("Go Home"), no header/footer nav — because the header and
 * footer are rendered per-page, not in the root layout. It now
 * reuses the existing SiteHeader / SiteFooter like every other
 * page (see app/about/page.tsx). The interactive buttons live in
 * the client component NotFoundActions.
 */
export const metadata: Metadata = {
  title: 'Page not found',
  description:
    "The page you're looking for doesn't exist or has been moved. Go back or return to the SmartBuy AI homepage.",
};

export default function NotFoundPage() {
  return (
    <div className="flex min-h-screen flex-col">
      <SiteHeader />
      <main className="flex flex-1 flex-col items-center justify-center bg-background px-4 py-12 text-center">
        <div className="flex h-16 w-16 items-center justify-center rounded-full bg-primary/10 mb-6">
          <Sparkles className="h-8 w-8 text-primary" />
        </div>
        {/* Decorative "404": muted-foreground at 20% opacity is 1.29:1 —
            far below the 3:1 WCAG AA minimum even for large text
            (Lighthouse color-contrast flags it despite aria-hidden,
            because it is visible on screen). 80% opacity is 3.24:1
            in light mode and 5.15:1 in dark mode — it passes while
            staying the faintest large-text treatment that does. */}
        <div className="text-8xl font-bold text-muted-foreground/80 mb-4" aria-hidden="true">404</div>
        <h1 className="text-3xl font-bold tracking-tight mb-3">Page not found</h1>
        <p className="text-muted-foreground max-w-md mb-8">
          The page you&apos;re looking for doesn&apos;t exist or has been moved. The
          link may be mistyped, or the page may have been renamed. Let&apos;s
          get you back on track.
        </p>
        <NotFoundActions />
      </main>
      <SiteFooter />
    </div>
  );
}
