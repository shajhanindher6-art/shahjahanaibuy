'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { RefreshCw, Home, AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { logger } from '@/lib/config/logger';

/**
 * Phase 4 (perf/a11y) — scoped error boundary for the product
 * detail segment. Previously a failure anywhere in this segment
 * fell through to the root `app/error.tsx`; a scoped boundary
 * keeps the recovery UI next to the product the shopper was
 * viewing. Same pattern as the root boundary (log + Sentry,
 * Try Again + Go Home), with product-specific copy.
 */
export default function ProductErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    logger.error('Product page error', {
      message: error.message,
      digest: error.digest ?? null,
    });
  }, [error]);

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center bg-background px-4 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-full bg-destructive/10 mb-6">
        <AlertTriangle className="h-8 w-8 text-destructive" />
      </div>
      <h1 className="text-3xl font-bold tracking-tight mb-3">Something went wrong</h1>
      <p className="text-muted-foreground max-w-md mb-8">
        This product could not be loaded. Please try again — if the
        problem continues, browse other products or return home.
      </p>
      {error.digest && (
        <p className="text-xs text-muted-foreground mb-4">Error ID: {error.digest}</p>
      )}
      <div className="flex gap-3">
        <Button onClick={reset} variant="outline">
          <RefreshCw className="mr-2 h-4 w-4" />
          Try Again
        </Button>
        <Button asChild>
          <Link href="/products">
            <Home className="mr-2 h-4 w-4" />
            Browse Products
          </Link>
        </Button>
      </div>
    </div>
  );
}
