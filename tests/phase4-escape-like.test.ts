/**
 * Phase 4 (security, L4) — LIKE wildcard escaping.
 *
 * `services/products.ts` and `services/admin-products.ts` stripped
 * `%_,` from search terms but left `\` alone, so a term like `\%`
 * escaped the following `%` and turned it into a wildcard in the
 * PostgREST `ilike` pattern (search-behaviour injection, not data
 * exfiltration — but a wrong result set). All three sites now share
 * the one `escapeLike` from `services/admin.ts`, which escapes the
 * backslash FIRST, then `%` and `_`, so every special character
 * stays literal.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { escapeLike } from '@/services/admin';

const repoFile = (...parts: string[]) =>
  readFileSync(join(process.cwd(), ...parts), 'utf8');

describe('escapeLike (L4)', () => {
  it('escapes the backslash first, then % and _', () => {
    expect(escapeLike('100%')).toBe('100\\%');
    expect(escapeLike('a_b')).toBe('a\\_b');
    expect(escapeLike('a\\b')).toBe('a\\\\b');
    // The attack term: \% must become a literal backslash
    // followed by a literal %, never a wildcard.
    expect(escapeLike('\\%')).toBe('\\\\\\%');
    expect(escapeLike('plain')).toBe('plain');
    expect(escapeLike('')).toBe('');
  });

  it('the public + admin product search paths use escapeLike, not the strip regex', () => {
    for (const file of ['services/products.ts', 'services/admin-products.ts']) {
      const src = repoFile(file);
      expect(src).not.toContain("replace(/[%_,]/g, '')");
      expect(src).toContain('escapeLike(');
    }
    expect(repoFile('services', 'admin.ts')).toContain('export function escapeLike');
  });
});
