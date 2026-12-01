/**
 * Server-side Supabase client for use in Server Components, Route Handlers,
 * and Server Actions. Uses cookies for session management.
 */

import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';
import { env } from '@/lib/config/env';

export async function createSupabaseServerClient() {
  const cookieStore = cookies();

  return createServerClient(env.supabaseUrl, env.supabaseAnonKey, {
    // B3 (Task 9): Secure flag in production only — see
    // lib/supabase/client.ts for the @supabase/ssr 0.12.7
    // verification and the reasons httpOnly and maxAge are NOT
    // changed. sameSite ('lax', required for the PKCE
    // code-verifier cookie) and path ('/') are pinned explicitly
    // to the library defaults.
    cookieOptions: {
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
    },
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) =>
            cookieStore.set(name, value, options)
          );
        } catch {
          // The `setAll` method was called from a Server Component.
          // This can be ignored if you have middleware refreshing sessions.
        }
      },
    },
  });
}
