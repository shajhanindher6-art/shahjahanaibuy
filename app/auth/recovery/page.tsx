'use client';

/**
 * Password-reset page — Task 8 (F1 / M-12 / SV-10).
 *
 * Moved here from the deleted app/auth/callback/page.tsx: Next.js
 * forbids a page and a route handler in the same segment, and the
 * server route app/auth/callback/route.ts now owns /auth/callback.
 * This page holds ONLY the recovery branches that used to live
 * there — the reset form + the expired-link view.
 *
 * SECURITY — the form is gated on a SERVER-issued recovery marker,
 * not on "any authenticated session" (the old gate,
 * `getRecoverySessionState`, treated any signed-in user as valid):
 *
 *   - The server callback route issues an httpOnly marker cookie only
 *     after a genuine recovery exchange (see lib/auth/recovery-marker).
 *   - On load this page asks the server (`GET
 *     /api/v1/auth/recovery/authorization`) whether this browser holds
 *     a live marker. The form renders ONLY when the server says yes.
 *     An ordinary signed-in session has no marker and gets the
 *     expired-link view — never the form.
 *   - Submit goes to `POST /api/v1/auth/recovery/complete`, which
 *     re-verifies the marker server-side and only then updates the
 *     password and revokes the user's other sessions. The page never
 *     calls Supabase's `updateUser` directly.
 *
 * A visit with no `?type=recovery` (or an expired link) shows the
 * expired-link view: there is no recovery session to reset
 * against, so no form is rendered.
 */

import { useEffect, useState, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { RECOVERY_LINK_EXPIRED_MESSAGE } from '@/lib/auth/recovery-session';
import { isExpiredRecoveryLink } from '@/lib/auth/callback-state';
import { AuthShell } from '@/components/layout/auth-shell';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';

type AuthorizationState = 'checking' | 'authorized' | 'denied' | 'error';

interface CompleteResult {
  passwordChanged?: boolean;
  otherSessionsRevoked?: boolean;
  signedOutEverywhere?: boolean;
  redirect?: string | null;
  message?: string;
}

function ExpiredLinkShell() {
  return (
    <AuthShell
      title="Reset link expired"
      description="This link is no longer valid"
      footer={
        <Link href="/sign-in" className="font-medium text-primary hover:underline">
          Back to sign in
        </Link>
      }
    >
      <div className="space-y-4">
        <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">
          {RECOVERY_LINK_EXPIRED_MESSAGE}
        </div>
        <Button asChild className="w-full">
          <Link href="/forgot-password">Request a new reset link</Link>
        </Button>
      </div>
    </AuthShell>
  );
}

function AuthRecoveryContent() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const type = searchParams.get('type');
  const errorCode = searchParams.get('error_code');
  const isRecovery = type === 'recovery';
  // An expired recovery link branches to the expired-link copy —
  // checked before anything else, so it never shows a form that
  // can only fail.
  const isExpiredRecovery = isExpiredRecoveryLink(type, errorCode);

  const [authz, setAuthz] = useState<AuthorizationState>('checking');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [revocationWarning, setRevocationWarning] = useState<string | null>(null);

  // Ask the server whether this browser holds a live recovery marker.
  // Runs only for a recovery visit; the form renders only on 'authorized'.
  useEffect(() => {
    if (!isRecovery || isExpiredRecovery) return;
    let cancelled = false;
    async function checkAuthorization() {
      try {
        const res = await fetch('/api/v1/auth/recovery/authorization');
        if (!res.ok) {
          if (!cancelled) setAuthz('error');
          return;
        }
        const body = (await res.json()) as { data?: { authorized?: boolean } };
        if (!cancelled) setAuthz(body.data?.authorized === true ? 'authorized' : 'denied');
      } catch {
        if (!cancelled) setAuthz('error');
      }
    }
    checkAuthorization();
    return () => {
      cancelled = true;
    };
  }, [isRecovery, isExpiredRecovery]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    if (password.length < 8) {
      setError('Password must be at least 8 characters long');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match');
      return;
    }
    setLoading(true);
    try {
      const res = await fetch('/api/v1/auth/recovery/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const body = (await res.json().catch(() => null)) as {
        success?: boolean;
        data?: CompleteResult;
        error?: { message?: string };
      } | null;
      if (!res.ok || !body?.success) {
        setError(body?.error?.message ?? 'Failed to reset password. Please try again.');
        return;
      }
      const data = body.data ?? {};
      if (data.redirect) {
        router.push(data.redirect);
        return;
      }
      // Password changed but other-session revocation failed: honest
      // partial success — show the warning, do not pretend it all worked.
      if (data.passwordChanged && data.otherSessionsRevoked === false) {
        setRevocationWarning(
          data.message ??
            'Your password was changed, but we could not sign out your other sessions.'
        );
        return;
      }
      setError('Failed to reset password. Please try again.');
    } catch {
      setError('An unexpected error occurred. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  function retryAuthorization() {
    setAuthz('checking');
    fetch('/api/v1/auth/recovery/authorization')
      .then((res) => res.json())
      .then((body: { data?: { authorized?: boolean } }) =>
        setAuthz(body.data?.authorized === true ? 'authorized' : 'denied')
      )
      .catch(() => setAuthz('error'));
  }

  if (isExpiredRecovery || !isRecovery) {
    return <ExpiredLinkShell />;
  }

  if (revocationWarning) {
    return (
      <AuthShell
        title="Password changed — check your sessions"
        description="Your password was updated, but one step did not complete"
        footer={
          <Link href="/sign-in" className="font-medium text-primary hover:underline">
            Back to sign in
          </Link>
        }
      >
        <div className="space-y-4">
          <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">
            {revocationWarning}
          </div>
          <Button asChild className="w-full">
            <Link href="/dashboard">Continue to dashboard</Link>
          </Button>
        </div>
      </AuthShell>
    );
  }

  if (authz === 'checking') {
    return (
      <AuthShell title="Set a new password" description="Checking your reset link">
        <div className="flex flex-col items-center gap-4 py-8">
          <LoadingSpinner size="sm" />
          <p className="text-sm text-muted-foreground">Checking your reset link…</p>
        </div>
      </AuthShell>
    );
  }
  if (authz === 'denied') {
    return <ExpiredLinkShell />;
  }
  if (authz === 'error') {
    return (
      <AuthShell
        title="Set a new password"
        description="We could not check your reset link"
        footer={
          <Link href="/sign-in" className="font-medium text-primary hover:underline">
            Back to sign in
          </Link>
        }
      >
        <div className="space-y-4">
          <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">
            Something went wrong while checking your reset link. Please try again.
          </div>
          <Button className="w-full" onClick={retryAuthorization}>
            Try again
          </Button>
        </div>
      </AuthShell>
    );
  }
  return (
    <AuthShell
      title="Set a new password"
      description="Enter your new password below"
      footer={
        <Link href="/sign-in" className="font-medium text-primary hover:underline">
          Back to sign in
        </Link>
      }
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{error}</div>
        )}
        <div className="space-y-2">
          <Label htmlFor="password">New Password</Label>
          <Input
            id="password"
            type="password"
            placeholder="At least 8 characters"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            autoComplete="new-password"
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="confirmPassword">Confirm Password</Label>
          <Input
            id="confirmPassword"
            type="password"
            placeholder="Re-enter your password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            required
            autoComplete="new-password"
          />
        </div>
        <Button type="submit" className="w-full" disabled={loading}>
          {loading ? <LoadingSpinner size="sm" /> : 'Reset Password'}
        </Button>
      </form>
    </AuthShell>
  );
}

export default function AuthRecoveryPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center">
          <LoadingSpinner size="lg" />
        </div>
      }
    >
      <AuthRecoveryContent />
    </Suspense>
  );
}
