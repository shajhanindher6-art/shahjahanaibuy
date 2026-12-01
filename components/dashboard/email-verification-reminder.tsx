'use client';

import { useState } from 'react';
import { Mail, MailCheck, X } from 'lucide-react';
import { useAuth } from '@/features/auth';
import { shouldRedirectToVerifyEmail } from '@/lib/auth/email-verification';
import { formatCooldownSeconds, useResendCooldown } from '@/lib/auth/resend-cooldown';
import { Button } from '@/components/ui/button';

/**
 * Non-blocking email-verification reminder — Instant signup task.
 *
 * Replaces the old blocking dashboard redirect (app/dashboard/layout.tsx
 * used to bounce every unconfirmed email user to /verify-email before
 * the dashboard rendered). That redirect is gone: an unverified user
 * now reaches the dashboard immediately after signup and sees this
 * small banner instead. It is a nudge, not a gate — dismissing it
 * (or ignoring it) never blocks any permitted feature.
 *
 * Accuracy: the banner renders ONLY when the live session user is an
 * email/password account whose `email_confirmed_at` is still null —
 * the exact same predicate the old redirect used
 * (shouldRedirectToVerifyEmail). A confirmed user, a Google user, or
 * a user whose provider cannot be determined never sees it, and the
 * banner never claims an email is verified when it is not: it
 * disappears only when the session itself reports a confirmed email.
 * No verification state is stored anywhere (no column, no flag) —
 * the source of truth stays Supabase Auth's `email_confirmed_at`.
 *
 * Note on autoconfirm: when the owner turns "Confirm email" OFF in
 * the Supabase dashboard (the config change this task requires),
 * GoTrue confirms the user at signup, so new email signups arrive
 * with `email_confirmed_at` already set and this banner simply never
 * shows for them. That is correct behaviour, not a bug — there is
 * nothing left to verify. The banner still covers the genuinely
 * unconfirmed cases (accounts created while confirmation was on,
 * or users who signed up before the setting changed).
 */
export default function EmailVerificationReminder() {
  const { user, resendVerification } = useAuth();
  const [dismissed, setDismissed] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const { remainingSeconds, canSend, startCooldown } = useResendCooldown();

  // Not signed in yet, already dismissed this visit, or not an
  // unconfirmed email account: render nothing.
  if (!user || dismissed || !shouldRedirectToVerifyEmail(user)) return null;

  async function handleResend() {
    if (!canSend || !user?.email) return;
    setError('');
    setSending(true);
    try {
      const result = await resendVerification(user.email);
      if (result.success) {
        setSent(true);
        startCooldown();
      } else {
        setError(result.error || 'Failed to send verification email');
      }
    } catch {
      setError('An unexpected error occurred. Please try again.');
    } finally {
      setSending(false);
    }
  }

  return (
    <div
      role="status"
      className="mb-4 flex items-start gap-3 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm"
    >
      {sent ? (
        <MailCheck className="mt-0.5 h-5 w-5 shrink-0 text-amber-700 dark:text-amber-400" />
      ) : (
        <Mail className="mt-0.5 h-5 w-5 shrink-0 text-amber-700 dark:text-amber-400" />
      )}
      <div className="min-w-0 flex-1">
        {sent ? (
          <p className="font-medium text-amber-800 dark:text-amber-300">
            Verification email sent! Check your inbox for the link.
          </p>
        ) : (
          <>
            <p className="font-medium text-amber-800 dark:text-amber-300">
              Verify your email to improve account security.
            </p>
            <p className="mt-1 text-amber-700 dark:text-amber-400">
              Confirming your email proves you own this address. Sensitive actions such as
              deleting your account or managing billing stay locked until then.
            </p>
          </>
        )}
        {error && <p className="mt-1 text-destructive">{error}</p>}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleResend}
            disabled={sending || !canSend}
          >
            {sending
              ? 'Sending…'
              : sent
                ? canSend
                  ? 'Resend verification email'
                  : `Resend verification email in ${formatCooldownSeconds(remainingSeconds)}`
                : canSend
                  ? 'Send verification email'
                  : `Send verification email in ${formatCooldownSeconds(remainingSeconds)}`}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setDismissed(true)}>
            Dismiss
          </Button>
        </div>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={() => setDismissed(true)}
        aria-label="Dismiss email verification reminder"
        className="h-8 w-8 shrink-0 text-amber-700 hover:text-amber-900 dark:text-amber-400"
      >
        <X className="h-4 w-4" />
      </Button>
    </div>
  );
}
