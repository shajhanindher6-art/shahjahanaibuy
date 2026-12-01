/**
 * Delete-account card (Section 14, Chunk 7) — settings page.
 *
 * Permanently deletes the signed-in user's account and data
 * (DELETE /api/v1/account). The user must type DELETE exactly —
 * the button stays disabled until they do — and the card lists
 * what is deleted before they confirm. Deletion is permanent and
 * irreversible: there is no restore and no grace period. If the
 * server is not configured for deletion (no service-role key) the
 * API answers 503 and deletes nothing, and the card says so.
 */
'use client';

import { useRegion } from '@/components/region/region-provider';
import { tFor } from '@/lib/i18n';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Trash2 } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useAuth } from '@/features/auth';
import { useToast } from '@/hooks/use-toast';
import {
  DELETE_CONFIRMATION_TEXT,
  describeDeletionScope,
  isValidDeleteConfirmation,
} from '@/lib/account-deletion';

export function DeleteAccountCard() {
  const { language } = useRegion();
  const { signOut } = useAuth();
  const { toast } = useToast();
  const router = useRouter();
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Task 10 (F4, audit gap D2): set when the account was deleted
  // but the sign-out after it failed — the only action left is
  // signing out (the delete button is disabled in that state).
  const [signOutFailed, setSignOutFailed] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  const valid = isValidDeleteConfirmation(confirm);

  async function handleDelete() {
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    setSignOutFailed(false);
    try {
      const res = await fetch('/api/v1/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: DELETE_CONFIRMATION_TEXT }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setError(
          (json?.message as string | undefined) ??
            'Account deletion failed. Nothing was deleted — please try again.'
        );
        setBusy(false);
        return;
      }
    } catch {
      setError('Account deletion failed. Nothing was deleted — please try again.');
      setBusy(false);
      return;
    }
    // The account is deleted server-side here, so the session is
    // dead regardless — but a failed sign-out must not look
    // successful. Check the result: on failure, stay on this
    // page, show the error, and offer a sign-out retry instead of
    // redirecting to '/' with a stale local session. The toast
    // refers to the deletion, which did succeed. `busy` stays on
    // through the sign-out so the delete button cannot be
    // double-clicked, and is cleared in the finally on every exit
    // (no stuck loading state). The catch is belt-and-braces —
    // the provider's signOut() never throws (Task 10) — so an
    // unexpected exception here shows the sign-out error, never
    // the deletion error (the account WAS deleted).
    toast({ title: 'Your account has been deleted.' });
    try {
      const result = await signOut();
      if (!result.success) {
        setSignOutFailed(true);
        setError(
          result.error ??
            "Your account was deleted, but we couldn't sign you out. Please sign out below to finish."
        );
        return;
      }
      router.push('/');
    } catch {
      setSignOutFailed(true);
      setError(
        "Your account was deleted, but we couldn't sign you out. Please sign out below to finish."
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleSignOutRetry() {
    if (signingOut) return;
    setSigningOut(true);
    setError('');
    try {
      const result = await signOut();
      if (!result.success) {
        setError(
          result.error ?? "We couldn't sign you out. Check your connection and try again."
        );
        return;
      }
      router.push('/');
    } catch {
      setError("We couldn't sign you out. Check your connection and try again.");
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <Card className="border-red-200 dark:border-red-900">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-red-600 dark:text-red-400">
          <Trash2 className="h-5 w-5" /> {tFor(language, 'dashDeleteAccount')}
        </CardTitle>
        <CardDescription>
          Permanently delete your SmartBuy account and all of your data. This cannot be
          undone — there is no restore and no grace period.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          {describeDeletionScope().map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">
          Guest (browser-token) push rows and aggregate referral-click counts are not linked
          to your account and are not deleted.
        </p>
        <div className="space-y-2">
          <Label htmlFor="delete-confirm">
            Type {DELETE_CONFIRMATION_TEXT} to confirm
          </Label>
          <Input
            id="delete-confirm"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            placeholder={DELETE_CONFIRMATION_TEXT}
            autoComplete="off"
            disabled={busy}
          />
        </div>
        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        {signOutFailed && (
          <Button variant="outline" onClick={() => void handleSignOutRetry()} disabled={signingOut}>
            {signingOut ? 'Signing out…' : 'Sign out'}
          </Button>
        )}
        <Button
          variant="destructive"
          onClick={() => void handleDelete()}
          disabled={!valid || busy || signOutFailed}
        >
          {busy ? 'Deleting…' : 'Delete my account permanently'}
        </Button>
      </CardContent>
    </Card>
  );
}
