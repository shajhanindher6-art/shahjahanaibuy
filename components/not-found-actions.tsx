'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Home, ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui/button';

/**
 * Client-only actions for the 404 page (app/not-found.tsx).
 *
 * Split out because app/not-found.tsx is a server component so it
 * can export metadata (L-02: a distinct 404 title) — metadata
 * exports are not allowed in a 'use client' file. The "Go Back"
 * button needs the router, so it lives here; the rest of the 404
 * page stays server-rendered. The old
 * `href="javascript:history.back()"` is gone — javascript: URLs
 * are blocked by the strict CSP and are bad practice; the back
 * button uses the router.
 */
export function NotFoundActions() {
  const router = useRouter();

  return (
    <div className="flex gap-3">
      <Button variant="outline" onClick={() => router.back()}>
        <ArrowLeft className="mr-2 h-4 w-4" />
        Go Back
      </Button>
      <Button asChild>
        <Link href="/">
          <Home className="mr-2 h-4 w-4" />
          Go Home
        </Link>
      </Button>
    </div>
  );
}
