/**
 * Repair Agent B (B4, B7, B8, B13 + Google-button flag) — admin-guard
 * source tests. These pages/guards are server components whose
 * behaviour is pinned by the same read-the-source convention as
 * the existing admin-route-guard tests (no DB, no network).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
function read(rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

describe('users page requires permissions, not just a role name (B4)', () => {
  it('uses fetchProfileRoleWithPermissions + hasAdminPermission and never the name-only check', () => {
    const page = read('app/admin/users/page.tsx');
    expect(page).toContain('fetchProfileRoleWithPermissions');
    expect(page).toContain('hasAdminPermission');
    expect(page).not.toContain('fetchProfileRoleName');
    expect(page).not.toContain("roleName !== 'admin'");
  });
});

describe('non-admin access redirects with ?reason=forbidden (B13)', () => {
  it('admin layout names the denial', () => {
    expect(read('app/admin/layout.tsx')).toContain("redirect('/dashboard?reason=forbidden')");
  });

  it('requireAdminPage names the denial', () => {
    expect(read('lib/admin-page-guard.ts')).toContain("redirect('/dashboard?reason=forbidden')");
  });

  it('users page names the denial', () => {
    expect(read('app/admin/users/page.tsx')).toContain("redirect('/dashboard?reason=forbidden')");
  });
});

describe('admin client pages have a server wrapper (B7)', () => {
  const pages = [
    ['app/admin/community-deals/page.tsx', 'AdminCommunityDealsPage'],
    ['app/admin/intake/page.tsx', 'CatalogIntakePage'],
    ['app/admin/intake/ebay/page.tsx', 'EbayIntakePage'],
    ['app/admin/page.tsx', 'AdminPage'],
    ['app/admin/fact-check/page.tsx', 'FactCheckAdminPage'],
    ['app/admin/merchants/page.tsx', 'AdminMerchantsPage'],
  ] as const;

  it.each(pages)('%s calls requireAdminPage() before rendering the client component', (pagePath) => {
    expect(read(pagePath)).toContain('requireAdminPage');
    expect(read(pagePath)).toContain("from '@/lib/admin-page-guard'");
  });

  it.each(pages)('%s has a client component beside it', (pagePath) => {
    const clientPath = pagePath.replace('page.tsx', 'page-client.tsx');
    expect(existsSync(join(root, clientPath))).toBe(true);
    expect(read(clientPath)).toContain("'use client'");
  });

  it('community-deals no longer claims a client-side role check that does not exist (B7a)', () => {
    // Normalize comment markers + whitespace so wrapped comment
    // lines match as one phrase.
    const page = read('app/admin/community-deals/page-client.tsx')
      .replace(/\*/g, '')
      .replace(/\s+/g, ' ');
    expect(page).not.toContain('repeats the client-side role check');
    expect(page).toContain('does NOT repeat a client-side role check');
  });
});

describe('saved-searches has its own server gate (B8)', () => {
  it('checks getUser() and redirects to /sign-in when absent', () => {
    const page = read('app/dashboard/saved-searches/page.tsx');
    expect(page).toContain('createSupabaseServerClient');
    expect(page).toContain('supabase.auth.getUser()');
    expect(page).toContain("redirect('/sign-in?reason=session-expired')");
  });
});

describe('Google sign-in button is gated by the env flag', () => {
  it('renders nothing when NEXT_PUBLIC_ENABLE_GOOGLE_AUTH is off', () => {
    const button = read('components/auth/google-sign-in-button.tsx');
    expect(button).toContain('env.enableGoogleAuth');
    expect(button).toContain('if (!env.enableGoogleAuth) return null;');
  });
});
