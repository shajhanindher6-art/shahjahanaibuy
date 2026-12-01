// @vitest-environment jsdom
/**
 * Task 10 (F4) — the auth provider's signOut() contract.
 *
 * The provider's signOut() must ALWAYS return an AuthResult, never
 * throw. A network or server error is RETURNED as { error } by
 * @supabase/auth-js (verified in the installed 2.118.0:
 * GoTrueAdminApi.signOut returns { error } for any AuthError,
 * including AuthRetryableFetchError on a network failure, and
 * re-throws only non-AuthErrors), so the normal failure mode was
 * already handled by A6. Task 10's try/catch closes the remaining
 * case — an unexpected exception — so no caller can see an
 * unhandled rejection instead of an AuthResult. These tests render
 * the REAL provider against a fake Supabase client and drive all
 * three paths:
 *
 * - Success: { success: true }.
 * - Returned error: { success: false } with a friendly message
 *   (the raw error text never leaves the provider).
 * - Thrown error: the call RETURNS { success: false } instead of
 *   rejecting.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import React from 'react';

import { AuthProvider, useAuth } from '@/features/auth';
import type { AuthResult } from '@/types/auth';

afterEach(cleanup);

const mockClientSignOut = vi.hoisted(() => vi.fn());
const fakeClient = vi.hoisted(() => ({
  auth: {
    getSession: async () => ({ data: { session: null } }),
    onAuthStateChange: () => ({
      data: { subscription: { unsubscribe: () => {} } },
    }),
    signOut: mockClientSignOut,
  },
}));

vi.mock('@/lib/supabase/client', () => ({
  getSupabaseBrowserClient: () => fakeClient,
}));

// A ref object (not a plain `let`) holds the captured signOut:
// TypeScript narrows a `let` assigned inside a component closure to
// `never` after the null check, so the plain-variable form fails
// tsc with "Type 'never' has no call signatures".
const captured = { current: null as (() => Promise<AuthResult>) | null };

function Capture() {
  const { signOut } = useAuth();
  captured.current = signOut;
  return null;
}

function renderProvider() {
  // Note: do NOT reset captured.current to null here — TypeScript
  // tracks that assignment and narrows the read below to `null`
  // (hence `never` after the null check). Capture overwrites it on
  // every render, so no reset is needed.
  render(
    <AuthProvider>
      <Capture />
    </AuthProvider>
  );
  const signOut = captured.current;
  if (!signOut) throw new Error('signOut was not captured');
  return signOut;
}

describe('F4 — provider signOut() always returns an AuthResult', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('success: returns { success: true }', async () => {
    mockClientSignOut.mockResolvedValue({ error: null });
    const signOut = renderProvider();
    const result = await signOut();
    expect(result).toEqual({ success: true });
  });

  it('returned error: returns { success: false } with a friendly message', async () => {
    mockClientSignOut.mockResolvedValue({ error: new Error('server 500') });
    const signOut = renderProvider();
    const result = await signOut();
    expect(result.success).toBe(false);
    expect(typeof result.error).toBe('string');
    expect(result.error).toContain("couldn't sign you out");
  });

  it('thrown error: RETURNS { success: false } instead of rejecting', async () => {
    mockClientSignOut.mockRejectedValue(new Error('storage blew up'));
    const signOut = renderProvider();
    let result: AuthResult | undefined;
    let threw: unknown = null;
    try {
      result = await signOut();
    } catch (err) {
      threw = err;
    }
    expect(threw).toBeNull();
    expect(result?.success).toBe(false);
    expect(result?.error).toContain("couldn't sign you out");
  });

  it('repeated attempts: a failed sign-out can be retried and then succeed', async () => {
    mockClientSignOut
      .mockResolvedValueOnce({ error: new Error('network down') })
      .mockResolvedValueOnce({ error: null });
    const signOut = renderProvider();
    const first = await signOut();
    expect(first.success).toBe(false);
    const second = await signOut();
    expect(second).toEqual({ success: true });
    expect(mockClientSignOut).toHaveBeenCalledTimes(2);
  });
});
