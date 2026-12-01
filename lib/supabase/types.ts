/**
 * Shared Supabase client type for use in service functions.
 * Accepts any Supabase client instance (browser or server).
 *
 * The bare `SupabaseClient` (no type arguments) uses the
 * library's own `any` defaults — the same permissiveness as the
 * previous explicit `<any, any, any>`, without spelling `any` in
 * this file (see @typescript-eslint/no-explicit-any).
 */
export type AnySupabaseClient = import('@supabase/supabase-js').SupabaseClient;
