// @vitest-environment jsdom
/**
 * Task 10 (F4) — sign-out error handling: delete-account card (audit
 * gap D2) and the provider's signOut() contract.
 *
 * The original F4 (Task 7 + auth audit L-1/D2): a failed sign-out
 * looked successful because the result was ignored. The provider
 * and the sidebar were fixed by A6; the remaining local gap was
 * `components/dashboard/delete-account-card.tsx:61`, which called
 * `signOut()` after a successful server-side account deletion and
 * redirected to '/' unconditionally. These tests prove the fix:
 *
 * - Success: deletion + sign-out succeed -> toast + redirect, no error.
 * - Returned sign-out error: no redirect, error shown, a "Sign out"
 *   retry appears, and the delete button is disabled (the account is
 *   already gone, so there is nothing left to delete).
 * - Sign-out throws (unexpected exception): the same failure UI —
 *   never the deletion error (the account WAS deleted).
 * - Retry: a failed sign-out followed by a successful retry redirects.
 * - Loading state: after a failure the delete button is back to its
 *   idle label (never stuck on 'Deleting…') and the retry button is
 *   enabled (never stuck on 'Signing out…').
 * - Deletion failure (regression): sign-out is never attempted and
 *   the deletion error is shown.
 *
 * `useAuth`, the router, the toast, and `fetch` are mocked, following
 * the tests/section18-ux-jsdom.test.tsx pattern. The provider's own
 * throw handling (Task 10's try/catch) is covered in
 * tests/auth-provider-signout-f4.test.ts, which renders the real
 * provider against a fake Supabase client.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

import { DeleteAccountCard } from '@/components/dashboard/delete-account-card';
import { RegionProvider } from '@/components/region/region-provider';

afterEach(cleanup);

const mockSignOut = vi.hoisted(() => vi.fn());
const mockRouter = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const mockToast = vi.hoisted(() => vi.fn());
const mockFetch = vi.hoisted(() => vi.fn());

vi.mock('@/features/auth', () => ({
  useAuth: () => ({
    user: null,
    profile: null,
    role: 'user',
    isLoading: false,
    isAuthenticated: true,
    signIn: vi.fn(),
    signUp: vi.fn(),
    signInWithGoogle: vi.fn(),
    signOut: mockSignOut,
    resetPassword: vi.fn(),
    updatePassword: vi.fn(),
    resendVerification: vi.fn(),
    refreshProfile: vi.fn(),
  }),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/settings',
  useRouter: () => mockRouter,
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
}));

vi.mock('@/hooks/use-toast', () => ({
  useToast: () => ({ toast: mockToast }),
}));

function renderCard() {
  return render(
    <RegionProvider initialCountryCode="US" initialLanguage="en">
      <DeleteAccountCard />
    </RegionProvider>
  );
}

function typeDeleteConfirmation() {
  fireEvent.change(screen.getByPlaceholderText('DELETE'), {
    target: { value: 'DELETE' },
  });
}

function clickDelete() {
  fireEvent.click(
    screen.getByRole('button', { name: /Delete my account permanently|Deleting…/ })
  );
}

function deleteSucceeds() {
  mockFetch.mockResolvedValue({
    ok: true,
    json: async () => ({ success: true }),
  });
}

function deleteFails() {
  mockFetch.mockResolvedValue({
    ok: false,
    json: async () => ({ success: false, message: 'Deletion unavailable.' }),
  });
}

describe('F4 — delete-account card sign-out handling (D2)', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('successful sign-out: toast + redirect to /, no error', async () => {
    vi.stubGlobal('fetch', mockFetch);
    deleteSucceeds();
    mockSignOut.mockResolvedValue({ success: true });
    renderCard();
    typeDeleteConfirmation();
    clickDelete();

    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/'));
    expect(mockToast).toHaveBeenCalledWith({ title: 'Your account has been deleted.' });
    expect(screen.queryByText(/couldn't sign you out/i)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });

  it('returned sign-out error: no redirect, error shown, retry offered, delete disabled', async () => {
    vi.stubGlobal('fetch', mockFetch);
    deleteSucceeds();
    mockSignOut.mockResolvedValue({
      success: false,
      error: "We couldn't sign you out. Check your connection and try again.",
    });
    renderCard();
    typeDeleteConfirmation();
    clickDelete();

    await waitFor(() =>
      expect(screen.getByText(/couldn't sign you out/i)).toBeTruthy()
    );
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith({ title: 'Your account has been deleted.' });
    // The retry is offered and the delete action is gone — the
    // account is already deleted, so there is nothing to delete.
    // (jest-dom matchers are not registered here, so assert the
    // `disabled` property directly.)
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(
      (
        screen.getByRole('button', {
          name: 'Delete my account permanently',
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
  });

  it('sign-out throws: same failure UI, never the deletion error', async () => {
    vi.stubGlobal('fetch', mockFetch);
    deleteSucceeds();
    mockSignOut.mockRejectedValueOnce(new Error('network down'));
    renderCard();
    typeDeleteConfirmation();
    clickDelete();

    await waitFor(() =>
      expect(screen.getByText(/couldn't sign you out/i)).toBeTruthy()
    );
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(screen.queryByText(/Nothing was deleted/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  });

  it('repeated attempts: a failed sign-out followed by a successful retry redirects', async () => {
    vi.stubGlobal('fetch', mockFetch);
    deleteSucceeds();
    mockSignOut
      .mockResolvedValueOnce({
        success: false,
        error: "We couldn't sign you out. Check your connection and try again.",
      })
      .mockResolvedValueOnce({ success: true });
    renderCard();
    typeDeleteConfirmation();
    clickDelete();

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy()
    );
    expect(mockRouter.push).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/'));
    expect(mockSignOut).toHaveBeenCalledTimes(2);
  });

  it('loading state completes: after a failure the delete button is idle and the retry is enabled', async () => {
    vi.stubGlobal('fetch', mockFetch);
    deleteSucceeds();
    mockSignOut.mockResolvedValue({
      success: false,
      error: "We couldn't sign you out. Check your connection and try again.",
    });
    renderCard();
    typeDeleteConfirmation();
    clickDelete();

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy()
    );
    // 'Deleting…' is gone (busy cleared) and the retry is clickable.
    expect(screen.queryByRole('button', { name: 'Deleting…' })).toBeNull();
    expect(
      (screen.getByRole('button', { name: 'Sign out' }) as HTMLButtonElement)
        .disabled
    ).toBe(false);
    expect(
      (
        screen.getByRole('button', {
          name: 'Delete my account permanently',
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
  });

  it('deletion failure (regression): sign-out is never attempted, deletion error shown', async () => {
    vi.stubGlobal('fetch', mockFetch);
    deleteFails();
    renderCard();
    typeDeleteConfirmation();
    clickDelete();

    // The card shows the server's message (the mock returns
    // 'Deletion unavailable.'); the fallback ('Nothing was
    // deleted') is used only when the server sends no message.
    await waitFor(() =>
      expect(screen.getByText(/Deletion unavailable/i)).toBeTruthy()
    );
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });
});
