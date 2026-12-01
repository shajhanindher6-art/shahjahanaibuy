'use client';

import { Button } from '@/components/ui/button';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { env } from '@/lib/config/env';

/**
 * Shared Google sign-in button (Section 18, item 62 / audit §1 #77).
 *
 * The exact button + flow that used to live only on the sign-in
 * page ("Continue with Google") — extracted unchanged so sign-up
 * offers the same Google path. The OAuth call itself stays in the
 * caller's handler (`signInWithGoogle`); this component is only
 * the button.
 */
export function GoogleSignInButton({
  onClick,
  loading = false,
}: {
  onClick: () => void;
  loading?: boolean;
}) {
  // Gated here (not in features/auth/auth-provider.tsx, which
  // Agent A owns): when NEXT_PUBLIC_ENABLE_GOOGLE_AUTH is false
  // the button renders nothing, so no Google path is offered.
  // Default is enabled, so behaviour is unchanged unless the
  // owner turns the flag off.
  if (!env.enableGoogleAuth) return null;
  return (
    <Button variant="outline" className="w-full" onClick={onClick} disabled={loading}>
      {loading ? (
        <LoadingSpinner size="sm" />
      ) : (
        <svg className="h-5 w-5" viewBox="0 0 24 24" aria-hidden="true">
          <path
            fill="currentColor"
            d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
          />
          <path
            fill="currentColor"
            d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
          />
          <path
            fill="currentColor"
            d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
          />
          <path
            fill="currentColor"
            d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
          />
        </svg>
      )}
      <span className="ml-2">Continue with Google</span>
    </Button>
  );
}
