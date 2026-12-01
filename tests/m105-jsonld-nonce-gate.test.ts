/**
 * M-105 gate (Cycle 2, 2026-11-23) — every JSON-LD script tag carries
 * the per-request CSP nonce.
 *
 * The register counted 24 of 26 tags missing a nonce; a fresh
 * inventory found 23 inline tags (22 in app/ + PageJsonLd) of which
 * 13 already had one. Cycle 2 fixed the remaining 10 inline tags
 * and PageJsonLd itself (which covers its ~44 call sites in one
 * edit), so all 23 tags now carry `nonce={nonce ?? undefined}`.
 *
 * This test is the ratchet: it scans every .tsx file under app/
 * and components/ for `<script type="application/ld+json">` tags
 * and fails if any opening tag lacks a `nonce={...}` attribute, or
 * if its file does not obtain a nonce from one of the two approved
 * sources — `headers().get('x-nonce')` (server components) or
 * `useNonce()` (client components, via NonceProvider from the root
 * layout). A new JSON-LD tag must update the pinned count (23) in
 * the same change.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const EXPECTED_TAG_COUNT = 23;

function listTsx(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) listTsx(p, out);
    else if (entry.endsWith('.tsx')) out.push(p);
  }
  return out;
}

/** Opening <script …> tags that declare application/ld+json. */
const LD_JSON_TAG =
  /<script[\s\S]*?type="application\/ld\+json"[\s\S]*?>/g;

describe('M-105 — every JSON-LD script tag carries the CSP nonce', () => {
  it('every application/ld+json tag has a nonce attribute', () => {
    const files = [
      ...listTsx(join(process.cwd(), 'app')),
      ...listTsx(join(process.cwd(), 'components')),
    ];
    const missing: string[] = [];
    let count = 0;
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      for (const tag of src.match(LD_JSON_TAG) ?? []) {
        count += 1;
        if (!tag.includes('nonce={')) {
          missing.push(`${file.slice(process.cwd().length + 1)}: ${tag.trim().slice(0, 80)}`);
        }
      }
    }
    expect(count).toBe(EXPECTED_TAG_COUNT);
    expect(missing).toEqual([]);
  });

  it('every file with a JSON-LD tag obtains the nonce from headers() or useNonce()', () => {
    const files = [
      ...listTsx(join(process.cwd(), 'app')),
      ...listTsx(join(process.cwd(), 'components')),
    ];
    const noSource: string[] = [];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      if (!LD_JSON_TAG.test(src)) continue;
      LD_JSON_TAG.lastIndex = 0;
      if (
        !src.includes("headers().get('x-nonce')") &&
        !src.includes('useNonce()')
      ) {
        noSource.push(file.slice(process.cwd().length + 1));
      }
    }
    expect(noSource).toEqual([]);
  });

  it('PageJsonLd uses useNonce() — one edit covers all ~44 call sites', () => {
    const src = readFileSync(
      join(process.cwd(), 'components/seo/page-json-ld.tsx'),
      'utf8'
    );
    expect(src).toContain("import { useNonce } from '@/components/csp-nonce-context'");
    expect(src).toContain('const nonce = useNonce();');
    expect(src).toContain('nonce={nonce ?? undefined}');
  });
});
