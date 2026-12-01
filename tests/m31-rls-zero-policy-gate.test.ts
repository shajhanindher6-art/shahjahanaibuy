/**
 * M-31 gate (Cycle 2, 2026-11-23) — RLS zero-policy classification.
 *
 * A fresh parser over supabase/migrations/*.sql + supabase/*.sql
 * (line comments stripped, multi-line `CREATE POLICY … ON <table>`
 * matched) must keep finding exactly the 10 tables documented in
 * supabase/RLS_ZERO_POLICY_CLASSIFICATION.md. The register's count
 * of 14 was wrong: agent_memory, agent_rules, external_search_cache
 * and user_tech_budgets DO have policies (multi-line CREATE POLICY
 * statements the old parser missed). If a future migration adds a
 * policy to one of the 10 — or a new table lands with none — this
 * gate fails loudly and the classification doc must be updated in
 * the same change.
 *
 * The gate also pins the two real holes: affiliate_geo_clicks and
 * country_stores are the ONLY tables without RLS enabled at all
 * (prepared fix: migration 074, DO NOT APPLY), and the prepared
 * migrations 074/075 still carry their DO NOT APPLY headers.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The 10 zero-policy tables, per supabase/RLS_ZERO_POLICY_CLASSIFICATION.md. */
const ZERO_POLICY_TABLES = [
  'affiliate_geo_clicks',
  'api_key_usage',
  'app_waitlist',
  'availability_history',
  'country_stores',
  'creator_reward_events',
  'ebay_daily_usage',
  'guest_notification_queue',
  'product_clip_embeddings',
  'product_embeddings',
] as const;

/** Tables the register wrongly listed as zero-policy (they have policies). */
const WRONGLY_LISTED = [
  'agent_memory',
  'agent_rules',
  'external_search_cache',
  'user_tech_budgets',
] as const;

function stripLineComments(sql: string): string {
  return sql
    .split('\n')
    .map((line) => line.split('--', 1)[0])
    .join('\n');
}

function listSqlFiles(): string[] {
  const out: string[] = [];
  // Prepared (DO NOT APPLY) migrations are not part of the applied
  // chain — their ALTER TABLE ... ENABLE RLS lines must not count
  // as evidence that RLS is already enabled.
  const prepared = new Set([
    '20261123120000_074_enable_rls_server_only_tables.sql',
    '20261123120000_075_admin_audit_logs_admin_read.sql',
  ]);
  for (const dir of ['supabase/migrations', 'supabase']) {
    const abs = join(process.cwd(), dir);
    for (const entry of readdirSync(abs)) {
      if (entry.endsWith('.sql') && !prepared.has(entry)) out.push(join(abs, entry));
    }
  }
  return out;
}

interface Parsed {
  tables: Map<string, string>;
  policies: Map<string, number>;
  rlsEnabled: Set<string>;
}

function parseMigrations(): Parsed {
  const tables = new Map<string, string>();
  const policies = new Map<string, number>();
  const rlsEnabled = new Set<string>();
  const createTable =
    /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?public"?\.)?"?([a-z0-9_]+)"?/gi;
  const createPolicy =
    /CREATE\s+POLICY\s+(?:"[^"]+"|[a-z0-9_]+)\s+ON\s+(?:(?:"?public"?\.)?"?([a-z0-9_]+)"?)\s+FOR\s+(SELECT|INSERT|UPDATE|DELETE|ALL)/gi;
  const enableRls =
    /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"?public"?\.)?"?([a-z0-9_]+)"?\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/gi;
  for (const file of listSqlFiles()) {
    const sql = stripLineComments(readFileSync(file, 'utf8'));
    for (const m of sql.matchAll(createTable)) {
      tables.set(m[1].toLowerCase(), file);
    }
    for (const m of sql.matchAll(createPolicy)) {
      const t = m[1].toLowerCase();
      policies.set(t, (policies.get(t) ?? 0) + 1);
    }
    for (const m of sql.matchAll(enableRls)) {
      rlsEnabled.add(m[1].toLowerCase());
    }
  }
  return { tables, policies, rlsEnabled };
}

describe('M-31 — zero-policy table set', () => {
  it('is exactly the 10 classified tables (not the register’s 14)', () => {
    const { tables, policies } = parseMigrations();
    const zero = [...tables.keys()]
      .filter((t) => (policies.get(t) ?? 0) === 0)
      .sort();
    expect(zero).toEqual([...ZERO_POLICY_TABLES].sort());
  });

  it('the four register extras each have at least one policy', () => {
    const { policies } = parseMigrations();
    for (const t of WRONGLY_LISTED) {
      expect(policies.get(t) ?? 0, t).toBeGreaterThan(0);
    }
  });

  it('only affiliate_geo_clicks + country_stores lack RLS entirely', () => {
    const { tables, rlsEnabled } = parseMigrations();
    const noRls = [...tables.keys()]
      .filter((t) => !rlsEnabled.has(t))
      .sort();
    expect(noRls).toEqual(['affiliate_geo_clicks', 'country_stores']);
  });

  it('merchant_offers and product_qa are not zero-policy tables', () => {
    const { policies } = parseMigrations();
    expect(policies.get('merchant_offers') ?? 0).toBeGreaterThan(0);
    expect(policies.get('product_qa') ?? 0).toBeGreaterThan(0);
  });
});

describe('M-31 / H-4 — prepared migrations stay unapplied', () => {
  it('074 and 075 exist and carry the DO NOT APPLY header', () => {
    for (const file of [
      '20261123120000_074_enable_rls_server_only_tables.sql',
      '20261123120000_075_admin_audit_logs_admin_read.sql',
    ]) {
      const src = readFileSync(
        join(process.cwd(), 'supabase/migrations', file),
        'utf8'
      );
      expect(src).toContain('DO NOT APPLY');
      expect(src).toContain('prepared for owner review');
    }
  });

  it('075 aborts unless public.is_admin() exists (017 must be live first)', () => {
    const src = readFileSync(
      join(
        process.cwd(),
        'supabase/migrations',
        '20261123120000_075_admin_audit_logs_admin_read.sql'
      ),
      'utf8'
    );
    expect(src).toContain("proname = 'is_admin'");
    expect(src).toContain('apply migration 017 first');
  });
});
