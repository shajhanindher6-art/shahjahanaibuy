/**
 * Verification-email resend proxy — Repair Agent A (A5).
 *
 * Finding: resend went browser → Supabase directly
 * (`supabase.auth.resend` in the AuthProvider), with no server-side
 * rate limit — only the client-side 60s cooldown stood between a
 * caller and Supabase's email endpoint. This route is the thin
 * server half, following the reset-password proxy pattern:
 *
 *   - Rate limit: 5 attempts/min per IP (same as reset-password).
 *   - The resend runs here with the server (cookie) client.
 *
 * Anti-enumeration: the response is the same generic success
 * whether or not the email exists or is already confirmed (any
 * Supabase error is logged server-side, never surfaced). The
 * redirect target is always this site's own origin — never a
 * caller-supplied URL. The client-side 60s cooldown stays as well
 * (sign-up / verify-email pages), so the two layers stack.
 */
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { apiSuccess, badRequest } from '@/lib/api/responses';
import { logApiRequest, rateLimitResponse, getClientIp } from '@/lib/api/middleware';
import { validateBody } from '@/lib/api/validation';
import { logger } from '@/lib/config/logger';

const resendSchema = z.object({
  email: z.string().email('A valid email address is required'),
});

export async function POST(request: NextRequest) {
  logApiRequest(request, { endpoint: 'auth.resend' });
  const limited = await rateLimitResponse(`auth.resend:${getClientIp(request)}`, 5);
  if (limited) return limited;

  const body = await request.json().catch(() => null);
  const validation = validateBody(resendSchema, body ?? {});
  if (!validation.success) {
    const firstError = Object.values(validation.errors).flat()[0];
    return badRequest(firstError ?? 'Invalid request body');
  }
  const { email } = validation.data;

  try {
    const supabase = await createSupabaseServerClient();
    const { error } = await supabase.auth.resend({
      type: 'signup',
      email,
      options: {
        emailRedirectTo: `${new URL(request.url).origin}/auth/callback`,
      },
    });
    if (error) {
      // Logged server-side only; the client always sees the
      // generic success below (no account-enumeration signal).
      logger.warn('resend proxy: Supabase resend failed', {
        error: error.message,
      });
    }
  } catch (err) {
    logger.warn('resend proxy: resend request failed', {
      error: err instanceof Error ? err.message : 'unknown error',
    });
  }

  return apiSuccess({
    message: 'If an account exists for this email, a verification link has been sent.',
  });
}
