// @vitest-environment jsdom
/**
 * Task 8 (F1 / M-12) — the recovery page is now gated on a SERVER-issued
 * recovery marker, not on "any authenticated session".
 *
 * Rendered for real in jsdom (same pattern as
 * tests/section18-signup-page.test.ts). `fetch` is faked: the page asks
 * GET /api/v1/auth/recovery/authorization on load and POSTs the new
 * password to /api/v1/auth/recovery/complete. No Supabase, no network.
 *
 * The page's contract now:
 * - ?type=recovery + server says authorized → the reset form
 * - ?type=recovery + server says not authorized → the expired-link view
 * - ?type=recovery + authorization check fails → an error view with retry
 * - ?type=recovery&error_code=otp_expired → the expired-link view (and
 *   the authorization endpoint is never called)
 * - ?type=recovery while the check is in flight → checking state
 * - no ?type=recovery → the expired-link view (no fetch at all)
 * - a valid submit POSTs to /complete and follows the server's redirect
 *   (/dashboard normally, /sign-in when every session was revoked)
 * - a submit whose revocation failed shows the warning view, not a
 *   clean success and no redirect
 * - a failed submit shows the server error and stays put
 * - short / mismatched passwords are rejected client-side and never POST
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { createElement } from 'react';
import {
  render,
  screen,
  fireEvent,
  waitFor,
  cleanup,
} from '@testing-library/react';

const fakeRouter = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
}));

const fakeSearch = vi.hoisted(() => ({ current: 'type=recovery' }));

const fetchMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => fakeRouter,
  usePathname: () => '/auth/recovery',
  useSearchParams: () => new URLSearchParams(fakeSearch.current),
}));

vi.mock('lucide-react', () => {
  const stub = () => null;
  return {
    Sparkles: stub,
    Sun: stub,
    Moon: stub,
    Loader2: stub,
  };
});

// Imported after the mocks so the page uses the fakes.
import AuthRecoveryPage from '@/app/auth/recovery/page';

function jsonResponse(body: unknown, ok = true) {
  return Promise.resolve({
    ok,
    json: () => Promise.resolve(body),
  });
}

function setAuthorization(authorized: boolean) {
  fetchMock.mockImplementation((url: string) => {
    if (String(url).includes('/authorization')) {
      return jsonResponse({ success: true, data: { authorized } });
    }
    return jsonResponse({ success: true, data: { passwordChanged: true, otherSessionsRevoked: true, redirect: '/dashboard' } });
  });
}

function setCompleteResponse(body: unknown, ok = true) {
  fetchMock.mockImplementation((url: string) => {
    if (String(url).includes('/authorization')) {
      return jsonResponse({ success: true, data: { authorized: true } });
    }
    return jsonResponse(body, ok);
  });
}

async function fillAndSubmit(password: string, confirmPassword: string) {
  fireEvent.change(screen.getByLabelText('New Password'), {
    target: { value: password },
  });
  fireEvent.change(screen.getByLabelText('Confirm Password'), {
    target: { value: confirmPassword },
  });
  fireEvent.click(screen.getByRole('button', { name: /reset password/i }));
}

function completeCalls() {
  return fetchMock.mock.calls.filter(([url]) => String(url).includes('/complete'));
}

describe('AuthRecoveryPage — server-gated reset form (Task 8)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    vi.clearAllMocks();
    fakeSearch.current = 'type=recovery';
    setAuthorization(true);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders the reset form when the server authorizes the recovery', async () => {
    render(createElement(AuthRecoveryPage));
    await waitFor(() => expect(screen.getByLabelText('New Password')).toBeTruthy());
    expect(screen.getByText('Set a new password')).toBeTruthy();
    expect(screen.getByRole('button', { name: /reset password/i })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/auth/recovery/authorization');
  });

  it('renders the checking state while the authorization is in flight', async () => {
    let resolveAuth: (value: unknown) => void = () => {};
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAuth = resolve;
        })
    );
    render(createElement(AuthRecoveryPage));
    expect(screen.getByText('Checking your reset link…')).toBeTruthy();
    expect(screen.queryByLabelText('New Password')).toBeNull();
    resolveAuth({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { authorized: true } }),
    });
    await waitFor(() => expect(screen.getByLabelText('New Password')).toBeTruthy());
  });

  it('renders the expired view when the server denies the recovery (ordinary session, no marker)', async () => {
    setAuthorization(false);
    render(createElement(AuthRecoveryPage));
    await waitFor(() => expect(screen.getByText('Reset link expired')).toBeTruthy());
    expect(screen.queryByLabelText('New Password')).toBeNull();
  });

  it('renders the error view when the authorization check fails, and retry works', async () => {
    fetchMock
      .mockImplementationOnce(() => jsonResponse({ success: false }, false))
      .mockImplementationOnce(() =>
        jsonResponse({ success: true, data: { authorized: true } })
      );
    render(createElement(AuthRecoveryPage));
    await waitFor(() =>
      expect(screen.getByText('We could not check your reset link')).toBeTruthy()
    );
    expect(screen.queryByLabelText('New Password')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    await waitFor(() => expect(screen.getByLabelText('New Password')).toBeTruthy());
  });

  it('renders the expired view for an expired link (error_code=otp_expired) and never calls the server', async () => {
    fakeSearch.current = 'type=recovery&error_code=otp_expired';
    render(createElement(AuthRecoveryPage));
    expect(screen.getByText('Reset link expired')).toBeTruthy();
    expect(screen.queryByLabelText('New Password')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renders the expired view with no ?type=recovery and never calls the server', async () => {
    fakeSearch.current = '';
    render(createElement(AuthRecoveryPage));
    expect(screen.getByText('Reset link expired')).toBeTruthy();
    expect(screen.queryByLabelText('New Password')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a valid submit POSTs to /complete and redirects to /dashboard on success', async () => {
    render(createElement(AuthRecoveryPage));
    await waitFor(() => expect(screen.getByLabelText('New Password')).toBeTruthy());
    await fillAndSubmit('correct-horse-battery', 'correct-horse-battery');
    await waitFor(() => expect(completeCalls()).toHaveLength(1));
    const [, options] = completeCalls()[0] as [string, { body?: string }];
    expect(JSON.parse(options.body ?? '{}')).toEqual({ password: 'correct-horse-battery' });
    await waitFor(() => expect(fakeRouter.push).toHaveBeenCalledWith('/dashboard'));
  });

  it('a valid submit follows the server redirect to /sign-in when every session was revoked', async () => {
    setCompleteResponse({
      success: true,
      data: {
        passwordChanged: true,
        otherSessionsRevoked: true,
        signedOutEverywhere: true,
        redirect: '/sign-in',
      },
    });
    render(createElement(AuthRecoveryPage));
    await waitFor(() => expect(screen.getByLabelText('New Password')).toBeTruthy());
    await fillAndSubmit('correct-horse-battery', 'correct-horse-battery');
    await waitFor(() => expect(fakeRouter.push).toHaveBeenCalledWith('/sign-in'));
  });

  it('a submit whose revocation failed shows the warning view instead of redirecting', async () => {
    setCompleteResponse({
      success: true,
      data: {
        passwordChanged: true,
        otherSessionsRevoked: false,
        signedOutEverywhere: false,
        redirect: null,
        message: 'Your password was changed, but we could not sign out your other sessions.',
      },
    });
    render(createElement(AuthRecoveryPage));
    await waitFor(() => expect(screen.getByLabelText('New Password')).toBeTruthy());
    await fillAndSubmit('correct-horse-battery', 'correct-horse-battery');
    await waitFor(() =>
      expect(screen.getByText('Password changed — check your sessions')).toBeTruthy()
    );
    expect(screen.getByText(/could not sign out your other sessions/)).toBeTruthy();
    expect(fakeRouter.push).not.toHaveBeenCalled();
  });

  it('shows the server error and stays put when the reset fails', async () => {
    setCompleteResponse(
      { success: false, error: { code: 'UNAUTHORIZED', message: 'This reset link is invalid or has expired. Request a new one.' } },
      false
    );
    render(createElement(AuthRecoveryPage));
    await waitFor(() => expect(screen.getByLabelText('New Password')).toBeTruthy());
    await fillAndSubmit('correct-horse-battery', 'correct-horse-battery');
    await waitFor(() =>
      expect(screen.getByText('This reset link is invalid or has expired. Request a new one.')).toBeTruthy()
    );
    expect(fakeRouter.push).not.toHaveBeenCalled();
  });

  it('blocks a short password client-side: error shown, /complete never called', async () => {
    render(createElement(AuthRecoveryPage));
    await waitFor(() => expect(screen.getByLabelText('New Password')).toBeTruthy());
    await fillAndSubmit('short', 'short');
    await waitFor(() =>
      expect(screen.getByText('Password must be at least 8 characters long')).toBeTruthy()
    );
    expect(completeCalls()).toHaveLength(0);
    expect(fakeRouter.push).not.toHaveBeenCalled();
  });

  it('blocks mismatched passwords client-side: error shown, /complete never called', async () => {
    render(createElement(AuthRecoveryPage));
    await waitFor(() => expect(screen.getByLabelText('New Password')).toBeTruthy());
    await fillAndSubmit('correct-horse-battery', 'different-password');
    await waitFor(() => expect(screen.getByText('Passwords do not match')).toBeTruthy());
    expect(completeCalls()).toHaveLength(0);
    expect(fakeRouter.push).not.toHaveBeenCalled();
  });
});
