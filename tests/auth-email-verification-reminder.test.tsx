// @vitest-environment jsdom
/**
 * Instant signup — dashboard reminder + Google redirect tests (jsdom).
 *
 * Reminder (components/dashboard/email-verification-reminder.tsx):
 * renders ONLY for a signed-in email/password user whose
 * `email_confirmed_at` is still null; never for a confirmed user,
 * a Google user, or an unknown-provider user; dismiss hides it;
 * Resend calls the provider's resendVerification with the user's
 * email and shows the sent state.
 *
 * Google (features/auth/auth-provider.tsx signInWithGoogle):
 * the real provider is rendered against a fake Supabase client —
 * a validated same-origin redirect is carried through as
 * ?next= on the OAuth redirectTo, an unsafe redirect is dropped,
 * and no argument keeps the plain /auth/callback default.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import type { User } from '@supabase/supabase-js';

afterEach(cleanup);

// --- Reminder: mocked useAuth ------------------------------------

const mockAuth = vi.hoisted(() => ({
  user: null as User | null,
  resendVerification: vi.fn(),
  // When true, useAuth delegates to the REAL hook (inside the real
  // AuthProvider) — used by the signInWithGoogle tests below. When
  // false, the reminder tests get this fake instead.
  useRealAuth: false,
}));

// Partial mock: keep the real AuthProvider (the provider tests
// render it for real) and only replace the useAuth hook.
vi.mock('@/features/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/auth')>();
  return {
    ...actual,
    useAuth: () => (mockAuth.useRealAuth ? actual.useAuth() : mockAuth),
  };
});

import EmailVerificationReminder from '@/components/dashboard/email-verification-reminder';

function unverifiedEmailUser(): User {
  return {
    id: 'user-1',
    email: 'a@example.com',
    email_confirmed_at: null,
    app_metadata: { provider: 'email' },
    identities: [{ provider: 'email' }],
  } as unknown as User;
}

function confirmedEmailUser(): User {
  return {
    ...unverifiedEmailUser(),
    email_confirmed_at: '2026-11-27T00:00:00.000Z',
  } as unknown as User;
}

function googleUser(): User {
  return {
    id: 'user-2',
    email: 'g@example.com',
    email_confirmed_at: '2026-11-27T00:00:00.000Z',
    app_metadata: { provider: 'google' },
    identities: [{ provider: 'google' }],
  } as unknown as User;
}

describe('EmailVerificationReminder', () => {
  afterEach(() => {
    vi.clearAllMocks();
    mockAuth.user = null;
    mockAuth.useRealAuth = false;
  });

  it('shows the exact brief wording for an unconfirmed email user', () => {
    mockAuth.user = unverifiedEmailUser();
    render(<EmailVerificationReminder />);
    expect(
      screen.getByText('Verify your email to improve account security.')
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send verification email' })).toBeTruthy();
  });

  it('renders nothing for a confirmed user', () => {
    mockAuth.user = confirmedEmailUser();
    const { container } = render(<EmailVerificationReminder />);
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing for a Google user', () => {
    mockAuth.user = googleUser();
    const { container } = render(<EmailVerificationReminder />);
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing when signed out', () => {
    mockAuth.user = null;
    const { container } = render(<EmailVerificationReminder />);
    expect(container.innerHTML).toBe('');
  });

  it('Dismiss hides the banner', () => {
    mockAuth.user = unverifiedEmailUser();
    render(<EmailVerificationReminder />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Verify your email to improve account security.')).toBeNull();
  });

  it('Resend calls resendVerification with the user email and shows the sent state', async () => {
    mockAuth.user = unverifiedEmailUser();
    mockAuth.resendVerification.mockResolvedValue({ success: true });
    render(<EmailVerificationReminder />);
    fireEvent.click(screen.getByRole('button', { name: 'Send verification email' }));
    await waitFor(() =>
      expect(screen.getByText('Verification email sent! Check your inbox for the link.')).toBeTruthy()
    );
    expect(mockAuth.resendVerification).toHaveBeenCalledWith('a@example.com');
  });

  it('a failed resend shows the error and keeps the banner', async () => {
    mockAuth.user = unverifiedEmailUser();
    mockAuth.resendVerification.mockResolvedValue({
      success: false,
      error: 'Too many requests',
    });
    render(<EmailVerificationReminder />);
    fireEvent.click(screen.getByRole('button', { name: 'Send verification email' }));
    await waitFor(() => expect(screen.getByText('Too many requests')).toBeTruthy());
    expect(screen.getByText('Verify your email to improve account security.')).toBeTruthy();
  });
});

// --- signInWithGoogle: real provider, fake Supabase client --------

const mockOAuth = vi.hoisted(() => vi.fn());
const fakeClient = vi.hoisted(() => ({
  auth: {
    getSession: async () => ({ data: { session: null } }),
    onAuthStateChange: () => ({
      data: { subscription: { unsubscribe: () => {} } },
    }),
    signInWithOAuth: mockOAuth,
  },
}));

vi.mock('@/lib/supabase/client', () => ({
  getSupabaseBrowserClient: () => fakeClient,
}));

import { AuthProvider, useAuth } from '@/features/auth';
import type { AuthResult } from '@/types/auth';

const captured = { current: null as ((redirectTo?: string) => Promise<AuthResult>) | null };

function CaptureGoogle() {
  const { signInWithGoogle } = useAuth();
  captured.current = signInWithGoogle;
  return null;
}

function renderProviderAndCapture() {
  render(
    <AuthProvider>
      <CaptureGoogle />
    </AuthProvider>
  );
  const fn = captured.current;
  if (!fn) throw new Error('signInWithGoogle was not captured');
  return fn;
}

describe('signInWithGoogle — redirect is carried through OAuth', () => {
  afterEach(() => {
    vi.clearAllMocks();
    mockAuth.useRealAuth = false;
  });

  function renderProviderAndCaptureForGoogle() {
    mockAuth.useRealAuth = true;
    return renderProviderAndCapture();
  }

  it('no argument → plain /auth/callback, no ?next=', async () => {
    mockOAuth.mockResolvedValue({ error: null });
    const signInWithGoogle = renderProviderAndCaptureForGoogle();
    await signInWithGoogle();
    expect(mockOAuth).toHaveBeenCalledTimes(1);
    const redirectTo = mockOAuth.mock.calls[0][0].options.redirectTo as string;
    expect(redirectTo.endsWith('/auth/callback')).toBe(true);
    expect(redirectTo).not.toContain('?next=');
  });

  it('a safe same-origin path → ?next= (URL-encoded)', async () => {
    mockOAuth.mockResolvedValue({ error: null });
    const signInWithGoogle = renderProviderAndCaptureForGoogle();
    await signInWithGoogle('/billing');
    const redirectTo = mockOAuth.mock.calls[0][0].options.redirectTo as string;
    expect(redirectTo).toContain('/auth/callback?next=%2Fbilling');
  });

  it('an absolute URL is dropped, never appended (no open redirect)', async () => {
    mockOAuth.mockResolvedValue({ error: null });
    const signInWithGoogle = renderProviderAndCaptureForGoogle();
    await signInWithGoogle('https://evil.example/x');
    const redirectTo = mockOAuth.mock.calls[0][0].options.redirectTo as string;
    expect(redirectTo).not.toContain('?next=');
    expect(redirectTo).not.toContain('evil.example');
  });

  it('a path with a query string is encoded as one ?next= value', async () => {
    mockOAuth.mockResolvedValue({ error: null });
    const signInWithGoogle = renderProviderAndCaptureForGoogle();
    await signInWithGoogle('/dashboard?tab=x');
    const redirectTo = mockOAuth.mock.calls[0][0].options.redirectTo as string;
    expect(redirectTo).toContain('/auth/callback?next=%2Fdashboard%3Ftab%3Dx');
  });
});
