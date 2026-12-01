// @vitest-environment jsdom
/**
 * Section 18, item 72 (audit §1 #46), part 2 — the signup →
 * dashboard flow at its two other ends: the AuthProvider
 * `signUp` boundary (mocked Supabase browser client) and the
 * dashboard server guard.
 *
 * Before this file no test imported
 * `features/auth/auth-provider.tsx` or exercised the dashboard
 * layout guard; the signup page itself is covered in
 * tests/section18-signup-page.test.ts.
 *
 * Contracts pinned here (as coded):
 * - AuthProvider.signUp passes { email, password,
 *   options: { data: { full_name } } } to
 *   supabase.auth.signUp and returns { success: true } when a
 *   session comes back, { success: true, error: <verify-email
 *   message> } when it does not, { success: false, error }
 *   when Supabase errors — the three shapes the sign-up page
 *   branches on (redirect / message / error).
 * - DashboardLayout: no user → redirect('/sign-in?reason=
 *   session-expired') (thrown, as Next's redirect() works); an
 *   unconfirmed email/password user → the DashboardShell element
 *   with the non-blocking EmailVerificationReminder above the
 *   caller's children (instant signup: the old Section 18 Phase 2
 *   item 6 redirect to /verify-email is GONE — verification is
 *   optional for normal access, and the sb_verify_skipped cookie
 *   is no longer consulted by the layout); a confirmed user → the
 *   DashboardShell element with the reminder (which renders
 *   nothing for them) and the caller's children.
 *
 * NOTE (file shape): `.test.ts` cannot contain JSX, so rendering
 * uses `createElement` (same pattern as tests/bnpl-line.test.ts).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { createElement, type ReactElement } from 'react';
import { render, act, waitFor, cleanup } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';

const fakeBrowser = vi.hoisted(() => ({
  signUp: vi.fn(),
  session: null as { user: { id: string; email?: string } } | null,
  authHandler: null as
    | ((event: string, session: { user: { id: string } } | null) => void)
    | null,
}));

const fakeReferral = vi.hoisted(() => ({
  peek: vi.fn(),
  clear: vi.fn(),
  submit: vi.fn(),
}));

const fakeServerSession = vi.hoisted(() => ({
  user: null as {
    id: string;
    email_confirmed_at?: string | null;
    app_metadata?: { provider?: string };
  } | null,
  skipCookie: false,
}));

vi.mock('next/headers', () => ({
  cookies: () => ({
    get: (name: string) =>
      name === 'sb_verify_skipped' && fakeServerSession.skipCookie
        ? { value: '1' }
        : undefined,
  }),
}));

vi.mock('@/lib/supabase/client', () => ({
  getSupabaseBrowserClient: () => ({
    auth: {
      signUp: (...args: unknown[]) => fakeBrowser.signUp(...args),
      getSession: async () => ({ data: { session: fakeBrowser.session } }),
      onAuthStateChange: (
        cb: (event: string, session: { user: { id: string } } | null) => void
      ) => {
        fakeBrowser.authHandler = cb;
        return {
          data: { subscription: { unsubscribe: () => undefined } },
        };
      },
    },
  }),
}));

vi.mock('@/services/profiles', () => ({
  getProfile: async () => null,
}));

vi.mock('@/lib/guest-merge', () => ({
  runGuestMerge: async () => undefined,
}));

vi.mock('@/lib/referral', () => ({
  peekPendingReferralCode: (...args: unknown[]) => fakeReferral.peek(...args),
  clearPendingReferralCode: (...args: unknown[]) => fakeReferral.clear(...args),
  submitReferralAttribution: (...args: unknown[]) => fakeReferral.submit(...args),
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      getUser: async () => ({
        data: { user: fakeServerSession.user },
        error: null,
      }),
    },
  }),
}));

vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

// Imported after the mocks so the modules under test use the fakes.
import { AuthProvider, useAuth } from '@/features/auth';
import type { AuthContextValue, AuthResult } from '@/types/auth';
import DashboardLayout from '@/app/dashboard/layout';
import DashboardShell from '@/components/layout/dashboard-shell';
import EmailVerificationReminder from '@/components/dashboard/email-verification-reminder';

describe('AuthProvider.signUp — Supabase boundary', () => {
  let captured: AuthContextValue | undefined;

  function Probe() {
    captured = useAuth();
    return null;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    captured = undefined;
    fakeBrowser.session = null;
    fakeBrowser.signUp.mockResolvedValue({
      data: {
        user: { id: 'new-user-1', email: 'new@example.test' },
        session: { user: { id: 'new-user-1' } },
      },
      error: null,
    });
    render(createElement(AuthProvider, null, createElement(Probe)));
  });

  it('passes email/password/full_name to supabase.auth.signUp and returns success with a session', async () => {
    let result: AuthResult | undefined;
    await act(async () => {
      result = await captured?.signUp(
        'new@example.test',
        'correct-horse-battery',
        'New User'
      );
    });
    // Repair Agent A (A10): the direct fallback now sends the same
    // emailRedirectTo as the proxy path (/auth/callback) instead of
    // letting Supabase's default redirect apply.
    expect(fakeBrowser.signUp).toHaveBeenCalledWith({
      email: 'new@example.test',
      password: 'correct-horse-battery',
      options: {
        data: { full_name: 'New User' },
        emailRedirectTo: expect.stringContaining('/auth/callback'),
      },
    });
    expect(result).toEqual({ success: true });
  });

  it('returns success + the verify-email message when no session comes back (confirmation required)', async () => {
    fakeBrowser.signUp.mockResolvedValue({
      data: { user: { id: 'new-user-1' }, session: null },
      error: null,
    });
    let result: AuthResult | undefined;
    await act(async () => {
      result = await captured?.signUp(
        'new@example.test',
        'correct-horse-battery',
        'New User'
      );
    });
    expect(result).toEqual({
      success: true,
      error: 'Account created! Check your email to confirm your account.',
    });
  });

  it('returns success + a generic message when the email is already registered (enumeration protection, item 5)', async () => {
    // Section 18 Phase 2 item 5 (audit §1 #55): Supabase's
    // "User already registered" would let an attacker enumerate
    // registered emails, so signUp maps it to the same generic
    // "check your email" wording a fresh sign-up shows — reported
    // as success-with-message, indistinguishable from a new
    // account creation. The raw "already registered" text must
    // never surface.
    fakeBrowser.signUp.mockResolvedValue({
      data: { user: null, session: null },
      error: { message: 'User already registered' },
    });
    let result: AuthResult | undefined;
    await act(async () => {
      result = await captured?.signUp(
        'taken@example.test',
        'correct-horse-battery',
        'Taken User'
      );
    });
    expect(result).toEqual({
      success: true,
      error: "If this email is registered, you'll receive a confirmation link",
    });
    expect(result?.error).not.toContain('already registered');
  });

  it('returns success:false with a mapped message for any other signup error', async () => {
    fakeBrowser.signUp.mockResolvedValue({
      data: { user: null, session: null },
      error: { message: 'Database error saving new user' },
    });
    let result: AuthResult | undefined;
    await act(async () => {
      result = await captured?.signUp(
        'new@example.test',
        'correct-horse-battery',
        'New User'
      );
    });
    expect(result?.success).toBe(false);
    expect(typeof result?.error).toBe('string');
    expect((result?.error as string).length).toBeGreaterThan(0);
    // Never the raw provider text.
    expect(result?.error).not.toContain('Database error saving new user');
  });
});

describe('DashboardLayout — server guard (signup → dashboard, second end)', () => {
  beforeEach(() => {
    fakeServerSession.user = null;
    fakeServerSession.skipCookie = false;
  });

  it('redirects an anonymous visitor to /sign-in with the session-expired reason (redirect throws, as Next does)', async () => {
    await expect(
      DashboardLayout({ children: createElement('p', null, 'dash-kid') })
    ).rejects.toThrow('/sign-in?reason=session-expired');
  });

  it('lets an unconfirmed email/password user straight into the dashboard — no /verify-email redirect (instant signup)', async () => {
    // The old item 6 gate redirected here; verification is now
    // optional for normal access, so the layout renders the shell
    // with the reminder banner above the caller's children.
    fakeServerSession.user = {
      id: 'test-user-1',
      email_confirmed_at: null,
      app_metadata: { provider: 'email' },
    };
    const el = await DashboardLayout({
      children: createElement('p', null, 'dash-kid'),
    });
    expect(el.type).toBe(DashboardShell);
    const kids = el.props.children as ReactElement[];
    expect(Array.isArray(kids)).toBe(true);
    expect(kids).toHaveLength(2);
    expect(kids[0].type).toBe(EmailVerificationReminder);
    expect(renderToStaticMarkup(createElement('div', null, kids[1]))).toContain('dash-kid');
  });

  it('the legacy sb_verify_skipped cookie no longer gates anything — the shell renders with or without it', async () => {
    fakeServerSession.user = {
      id: 'test-user-1',
      email_confirmed_at: null,
      app_metadata: { provider: 'email' },
    };
    fakeServerSession.skipCookie = true;
    const el = await DashboardLayout({
      children: createElement('p', null, 'dash-kid'),
    });
    expect(el.type).toBe(DashboardShell);
  });

  it('renders the shell with the callers children for a confirmed signed-in user', async () => {
    fakeServerSession.user = {
      id: 'test-user-1',
      email_confirmed_at: '2026-11-01T00:00:00.000Z',
      app_metadata: { provider: 'email' },
    };
    const el = await DashboardLayout({
      children: createElement('p', null, 'dash-kid'),
    });
    expect(el.type).toBe(DashboardShell);
    // The shell now also carries the reminder as its first child
    // (it renders nothing at runtime for a confirmed user — see
    // tests/auth-email-verification-reminder.test.tsx); render only
    // the caller's children here, since the reminder needs its
    // AuthProvider to mount.
    const kids = el.props.children as ReactElement[];
    expect(Array.isArray(kids)).toBe(true);
    expect(kids).toHaveLength(2);
    expect(kids[0].type).toBe(EmailVerificationReminder);
    const html = renderToStaticMarkup(createElement('div', null, kids[1]));
    expect(html).toContain('dash-kid');
  });
});

describe('AuthProvider SIGNED_IN referral attribution (Repair Agent C, D3)', () => {
  // Attribution moved here from the deleted
  // app/auth/callback/page.tsx: on SIGNED_IN the provider peeks
  // for a pending ?ref= code (stored by the sign-up page), fires
  // submitReferralAttribution fire-and-forget, and clears the
  // code unless the outcome is 'retry' — the deleted page's exact
  // logic, including its idempotency (the server only writes when
  // profiles.referred_by is NULL and no referral_signups row
  // exists). TOKEN_REFRESHED / SIGNED_OUT must never attribute.
  afterEach(() => cleanup());

  function Probe() {
    return null;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    fakeBrowser.session = null;
    fakeBrowser.authHandler = null;
    fakeReferral.peek.mockReturnValue('sb-aaaaaaaaaa');
    fakeReferral.submit.mockResolvedValue('attributed');
    render(createElement(AuthProvider, null, createElement(Probe)));
  });

  async function fireAuthEvent(
    event: string,
    session: { user: { id: string } } | null
  ) {
    await act(async () => {
      fakeBrowser.authHandler?.(event, session);
    });
  }

  it('attributes a pending code on SIGNED_IN and clears it on attributed', async () => {
    await fireAuthEvent('SIGNED_IN', { user: { id: 'user-1' } });
    await waitFor(() =>
      expect(fakeReferral.submit).toHaveBeenCalledWith('sb-aaaaaaaaaa')
    );
    await waitFor(() => expect(fakeReferral.clear).toHaveBeenCalled());
  });

  it('attributes a pending code on SIGNED_IN and clears it on ignored', async () => {
    fakeReferral.submit.mockResolvedValue('ignored');
    await fireAuthEvent('SIGNED_IN', { user: { id: 'user-1' } });
    await waitFor(() =>
      expect(fakeReferral.submit).toHaveBeenCalledWith('sb-aaaaaaaaaa')
    );
    await waitFor(() => expect(fakeReferral.clear).toHaveBeenCalled());
  });

  it('keeps the code stored on SIGNED_IN when the outcome is retry', async () => {
    fakeReferral.submit.mockResolvedValue('retry');
    await fireAuthEvent('SIGNED_IN', { user: { id: 'user-1' } });
    await waitFor(() =>
      expect(fakeReferral.submit).toHaveBeenCalledWith('sb-aaaaaaaaaa')
    );
    // Give the .then() a tick to run, then assert clear never came.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeReferral.clear).not.toHaveBeenCalled();
  });

  it('does not submit when no referral code is pending', async () => {
    fakeReferral.peek.mockReturnValue(null);
    await fireAuthEvent('SIGNED_IN', { user: { id: 'user-1' } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeReferral.submit).not.toHaveBeenCalled();
    expect(fakeReferral.clear).not.toHaveBeenCalled();
  });

  it('does not attribute on TOKEN_REFRESHED even with a pending code', async () => {
    await fireAuthEvent('TOKEN_REFRESHED', { user: { id: 'user-1' } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeReferral.submit).not.toHaveBeenCalled();
    expect(fakeReferral.clear).not.toHaveBeenCalled();
  });

  it('does not attribute on SIGNED_OUT even with a pending code', async () => {
    await fireAuthEvent('SIGNED_OUT', null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeReferral.submit).not.toHaveBeenCalled();
    expect(fakeReferral.clear).not.toHaveBeenCalled();
  });
});
