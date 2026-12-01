/**
 * Browser-side Supabase client singleton.
 * Uses the anon key — RLS policies enforce data isolation.
 */

import { createBrowserClient } from '@supabase/ssr';
import { env } from '@/lib/config/env';

export function createClient() {
  return createBrowserClient(env.supabaseUrl, env.supabaseAnonKey, {
    // B3 (Task 9): Secure flag in production only (HTTPS-only
    // hosting); local dev stays http, where a secure cookie would
    // never be set. Verified against @supabase/ssr 0.12.7:
    // `cookieOptions?: CookieOptionsWithName`, where CookieOptions
    // = Partial<SerializeOptions> (includes `secure`). httpOnly
    // is NOT changed (the browser client reads the session from
    // document.cookie — verified in the installed library's
    // cookies.js — so an httpOnly session cookie would break
    // sign-in persistence) and maxAge is NOT changed (owner
    // decision; the library also forces its 400-day default on
    // every set, so cookieOptions could not shorten it anyway).
    // sameSite and path are pinned explicitly to the library
    // defaults: 'lax' is REQUIRED for the PKCE code-verifier
    // cookie (it must travel on the top-level GET back from the
    // IdP — 'strict' would break OAuth), '/' is required
    // app-wide, and pinning guards against a future library
    // default change silently weakening the posture.
    cookieOptions: {
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
    },
  });
}

let client: ReturnType<typeof createClient> | null = null;

export function getSupabaseBrowserClient() {
  if (!client) {
    client = createClient();
  }
  return client;
}
