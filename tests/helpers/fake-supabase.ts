/**
 * Phase 4 (Audit 4, T4/T5) — shared filter-faithful fake Supabase
 * client for tests.
 *
 * The suite's hand-rolled fakes mostly IGNORE filters: their
 * chain methods are no-ops and `then` returns every row in the
 * table, so a test can pass while production code filters wrong
 * (or a query that should return nothing returns everything).
 * `verificationFakeClient` (tests/final100-verification-spine.
 * test.ts) is the one exception — it applies eq/is/lt. This
 * helper generalises that pattern so new tests (and migrated old
 * ones) get a fake that behaves like PostgREST:
 *
 * - Every filter is applied: eq / neq / is / gt / gte / lt / lte /
 *   in / like / ilike / or (comma-separated `col.op.value`
 *   conditions, any match) / order / limit / range.
 * - maybeSingle / single follow PostgREST: 0 rows → data null
 *   (maybeSingle) or a PGRST116 error (single); >1 row →
 *   PGRST116 for both. (The Phase 3 M2 fix exists because a
 *   production fake discarded exactly this error.)
 * - The row store is MUTABLE and shared: an insert is visible to
 *   a later select in the same test — the duplicate-batch intake
 *   test depends on this (two rows, same GTIN, one approve call).
 * - Writes are recorded (inserts / updates / deletes) for
 *   assertions, and update/delete apply only to filtered rows.
 * - select(columns, { count }) projects only the requested
 *   columns (Phase 5 WS3): '*' returns the full row; a plain
 *   list returns only those keys; 'alias:col' renames. A
 *   segment containing '(' (embedded select / aggregate) is
 *   NOT modelled — the full row is returned instead (see
 *   projectRow). count 'planned'/'estimated' returns the same
 *   exact in-memory count as 'exact' (real Postgres returns an
 *   estimate there, which an in-memory store cannot reproduce
 *   — documented, not hidden).
 * - is('col', null) matches a row where the key is missing
 *   (undefined) as well as null (Phase 5 WS3): the real column
 *   is always present, so a missing key in a seeded row means
 *   NULL, not "not null".
 * - or() parses PostgREST comma-separated conditions WITHOUT
 *   splitting inside double-quoted values (Phase 5 WS3), and
 *   unquotes them. Nested and()/or() groups are NOT supported.
 *
 * Deliberately NOT supported: joins / embedded selects
 * (`select('*, merchants(*)')` — production code that needs a
 * join keeps its own fake), rpc, and storage. A test that needs
 * one of those says so by not using this helper.
 *
 * Error injection: `failOn(table, error)` makes every query on
 * that table resolve that error (e.g. { code: '42P01' } for a
 * missing table); `failUpdate(table, predicate, error)` fails an
 * update whose patch matches the predicate (the pipeline fake's
 * 42703-on-verification-patch case).
 */
export type FakeRow = Record<string, unknown>;

export interface FakeSupabaseClient {
  client: {
    from(table: string): FakeChain;
    /** Live mutable row store (tests may seed or inspect it). */
    tables: Record<string, FakeRow[]>;
    inserts: Array<{ table: string; rows: FakeRow[] }>;
    updates: Array<{ table: string; patch: FakeRow; filters: Filter[] }>;
    deletes: Array<{ table: string; filters: Filter[] }>;
    failOn(table: string, error: { code?: string; message: string }): void;
    clearFailures(): void;
    /** Fail an update on `table` whose patch matches `predicate`. */
    failUpdateOn(
      table: string,
      predicate: (patch: FakeRow) => boolean,
      error: { code?: string; message: string }
    ): void;
  };
}

export interface Filter {
  op: string;
  column: string;
  value: unknown;
}

export interface FakeChain {
  select(columns?: string, opts?: { count?: 'exact' | 'planned' | 'estimated' }): FakeChain;
  insert(rows: FakeRow | FakeRow[]): FakeChain;
  update(patch: FakeRow): FakeChain;
  delete(): FakeChain;
  eq(column: string, value: unknown): FakeChain;
  neq(column: string, value: unknown): FakeChain;
  is(column: string, value: unknown): FakeChain;
  gt(column: string, value: unknown): FakeChain;
  gte(column: string, value: unknown): FakeChain;
  lt(column: string, value: unknown): FakeChain;
  lte(column: string, value: unknown): FakeChain;
  in(column: string, values: unknown[]): FakeChain;
  like(column: string, pattern: string): FakeChain;
  ilike(column: string, pattern: string): FakeChain;
  or(conditions: string): FakeChain;
  order(column: string, opts?: { ascending?: boolean }): FakeChain;
  limit(n: number): FakeChain;
  range(from: number, to: number): FakeChain;
  maybeSingle(): FakeChain;
  single(): FakeChain;
  then<TResult1 = unknown, TResult2 = never>(
    onFulfilled?: ((value: { data: FakeRow[] | FakeRow | null; error: { code?: string; message: string } | null; count?: number | null }) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2>;
}

function compareValues(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const as = String(a ?? '');
  const bs = String(b ?? '');
  return as < bs ? -1 : as > bs ? 1 : 0;
}

/** SQL LIKE: % = any run, _ = one char, \% \_ = literals. */
function likeMatch(value: unknown, pattern: string, caseInsensitive: boolean): boolean {
  if (typeof value !== 'string') return false;
  let regex = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\' && i + 1 < pattern.length) {
      regex += pattern[i + 1]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i++;
    } else if (ch === '%') regex += '.*';
    else if (ch === '_') regex += '.';
    else regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  regex += '$';
  // WS3: the 's' (dotAll) flag — SQL LIKE's % and _ match
  // newlines too; without it '.' stops at '\n' and a value
  // containing a newline could never match.
  return new RegExp(regex, caseInsensitive ? 'is' : 's').test(value);
}

/**
 * Split a PostgREST select list on top-level commas (commas
 * inside parens belong to an embedded select, not to the list).
 */
function splitTopLevel(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current !== '') parts.push(current);
  return parts
    .map((p) => p.trim())
    .filter(Boolean);
}

/**
 * Project a row onto the requested columns (PostgREST semantics).
 * - '*' (or no select) → the full row.
 * - 'col1, col2' → only those keys; a key absent from the stored
 *   row stays absent (never synthesised as undefined).
 * - 'alias:col' → the value of `col` under the key `alias`.
 * - Any segment containing '(' (embedded select, e.g.
 *   '*, merchants(*)', or an aggregate) is NOT modelled: the
 *   full row is returned instead of a wrong projection.
 */
function projectRow(row: FakeRow, columns: string | undefined): FakeRow {
  if (!columns || columns.trim() === '' || columns.trim() === '*') return row;
  const segments = splitTopLevel(columns);
  if (segments.some((s) => s.includes('('))) return row;
  const out: FakeRow = {};
  for (const segment of segments) {
    const colon = segment.indexOf(':');
    if (colon > 0) {
      const alias = segment.slice(0, colon).trim();
      const col = segment.slice(colon + 1).trim();
      if (col in row) out[alias] = row[col];
    } else if (segment in row) {
      out[segment] = row[segment];
    }
  }
  return out;
}

/**
 * Split a PostgREST or() argument on commas that are NOT inside
 * double quotes. A value containing a comma must be quoted in
 * PostgREST (`name.eq."a,b"`); an unquoted comma IS a separator.
 * A doubled "" inside quotes is an escaped quote. Nested
 * and()/or() groups are NOT supported — a condition starting
 * with 'and(' or 'or(' simply matches nothing.
 */
function splitOrConditions(value: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === '"' && value[i - 1] !== '\\') {
      if (inQuotes && value[i + 1] === '"') {
        current += '""';
        i++;
        continue;
      }
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ',' && !inQuotes) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current !== '') parts.push(current);
  return parts
    .map((p) => p.trim())
    .filter(Boolean);
}

/** Strip PostgREST double-quote wrapping from an or() value ("" → ", \" → "). */
function unquoteOrValue(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw
      .slice(1, -1)
      .replace(/""/g, '"')
      .replace(/\\"/g, '"');
  }
  return raw;
}

function applyFilter(row: FakeRow, filter: Filter): boolean {
  const v = row[filter.column];
  switch (filter.op) {
    case 'eq':
      // WS3 (gap 2 companion): PostgREST eq(col, null) IS NULL —
      // a missing key counts as NULL, same rule as is().
      if (filter.value === null) return v === null || v === undefined;
      return v === filter.value;
    case 'neq':
      // WS3 (gap 2 companion): PostgREST neq(col, null) is
      // IS NOT NULL, and any other neq against a NULL value is
      // NULL (never true) — a row whose value is NULL (or the
      // key is missing) is excluded from every neq.
      if (v === null || v === undefined) return false;
      if (filter.value === null || filter.value === undefined) return true;
      return v !== filter.value;
    case 'is':
      // WS3: a real Postgres column is always present, so IS
      // NULL matches a seeded row where the key is missing
      // (undefined) as well as an explicit null. Non-null values
      // keep strict equality.
      if (filter.value === null) return v === null || v === undefined;
      return v === filter.value;
    case 'gt':
      return compareValues(v, filter.value) > 0;
    case 'gte':
      return compareValues(v, filter.value) >= 0;
    case 'lt':
      return compareValues(v, filter.value) < 0;
    case 'lte':
      return compareValues(v, filter.value) <= 0;
    case 'in':
      return Array.isArray(filter.value) && filter.value.includes(v);
    case 'like':
      return likeMatch(v, String(filter.value), false);
    case 'ilike':
      return likeMatch(v, String(filter.value), true);
    case 'or': {
      // "col.op.value,col2.op2.value2" — any condition matching
      // passes the row. Values are strings here (PostgREST
      // syntax); compare loosely against the row value.
      // WS3: split on commas OUTSIDE double quotes, so a quoted
      // value containing a comma survives (the old split(',')-
      // silently dropped it). The column/op split uses only the
      // first two dots, so a quoted value containing dots also
      // survives; surrounding quotes are stripped.
      const conditions = splitOrConditions(String(filter.value));
      return conditions.some((condition) => {
        const firstDot = condition.indexOf('.');
        const secondDot = firstDot === -1 ? -1 : condition.indexOf('.', firstDot + 1);
        if (firstDot === -1 || secondDot === -1) return false;
        const column = condition.slice(0, firstDot);
        const op = condition.slice(firstDot + 1, secondDot);
        const raw = unquoteOrValue(condition.slice(secondDot + 1));
        const rowValue = row[column];
        if (op === 'eq') return String(rowValue ?? '') === raw;
        if (op === 'neq') return String(rowValue ?? '') !== raw;
        if (op === 'ilike') return likeMatch(rowValue, `%${raw}%`, true);
        if (op === 'like') return likeMatch(rowValue, `%${raw}%`, false);
        if (op === 'is') return raw === 'null' ? rowValue === null || rowValue === undefined : String(rowValue ?? '') === raw;
        return false;
      });
    }
    default:
      return true;
  }
}

export function createFakeSupabaseClient(
  initialRows: Record<string, FakeRow[]> = {}
): FakeSupabaseClient['client'] {
  const tables: Record<string, FakeRow[]> = {};
  for (const [table, rows] of Object.entries(initialRows)) {
    tables[table] = rows.map((r) => ({ ...r }));
  }
  const inserts: FakeSupabaseClient['client']['inserts'] = [];
  const updates: FakeSupabaseClient['client']['updates'] = [];
  const deletes: FakeSupabaseClient['client']['deletes'] = [];
  const failures = new Map<string, { code?: string; message: string }>();
  let updateFailure: { table: string; predicate: (patch: FakeRow) => boolean; error: { code?: string; message: string } } | null = null;

  const client = {
    tables,
    inserts,
    updates,
    deletes,
    failOn(table: string, error: { code?: string; message: string }) {
      failures.set(table, error);
    },
    clearFailures() {
      failures.clear();
      updateFailure = null;
    },
    failUpdateOn(
      table: string,
      predicate: (patch: FakeRow) => boolean,
      error: { code?: string; message: string }
    ) {
      updateFailure = { table, predicate, error };
    },
    from(table: string): FakeChain {
      const filters: Filter[] = [];
      let mode: 'select' | 'insert' | 'update' | 'delete' = 'select';
      let patch: FakeRow = {};
      let insertRows: FakeRow[] = [];
      let orderBy: { column: string; ascending: boolean } | null = null;
      let limitN: number | null = null;
      let rangeFrom: number | null = null;
      let rangeTo: number | null = null;
      let wantCount = false;
      let selectColumns: string | undefined;
      let singleMode: 'maybeSingle' | 'single' | null = null;

      const rows = () => tables[table] ?? [];
      const filtered = () => rows().filter((row) => filters.every((f) => applyFilter(row, f)));

      const chain: FakeChain = {
        select(columns?: string, opts?: { count?: 'exact' | 'planned' | 'estimated' }) {
          mode = 'select';
          selectColumns = columns;
          // WS3: 'planned'/'estimated' return the same exact
          // in-memory count as 'exact'. Real Postgres returns an
          // estimate for those two (it can differ from the exact
          // count); an in-memory store has no planner statistics
          // to estimate from, so the exact count is the honest
          // answer here — a test that needs estimate-vs-exact
          // divergence cannot use this helper.
          wantCount =
            opts?.count === 'exact' || opts?.count === 'planned' || opts?.count === 'estimated';
          return chain;
        },
        insert(input: FakeRow | FakeRow[]) {
          mode = 'insert';
          insertRows = Array.isArray(input) ? input : [input];
          return chain;
        },
        update(p: FakeRow) {
          mode = 'update';
          patch = p;
          return chain;
        },
        delete() {
          mode = 'delete';
          return chain;
        },
        eq(column: string, value: unknown) {
          filters.push({ op: 'eq', column, value });
          return chain;
        },
        neq(column: string, value: unknown) {
          filters.push({ op: 'neq', column, value });
          return chain;
        },
        is(column: string, value: unknown) {
          filters.push({ op: 'is', column, value });
          return chain;
        },
        gt(column: string, value: unknown) {
          filters.push({ op: 'gt', column, value });
          return chain;
        },
        gte(column: string, value: unknown) {
          filters.push({ op: 'gte', column, value });
          return chain;
        },
        lt(column: string, value: unknown) {
          filters.push({ op: 'lt', column, value });
          return chain;
        },
        lte(column: string, value: unknown) {
          filters.push({ op: 'lte', column, value });
          return chain;
        },
        in(column: string, values: unknown[]) {
          filters.push({ op: 'in', column, value: values });
          return chain;
        },
        like(column: string, pattern: string) {
          filters.push({ op: 'like', column, value: pattern });
          return chain;
        },
        ilike(column: string, pattern: string) {
          filters.push({ op: 'ilike', column, value: pattern });
          return chain;
        },
        or(conditions: string) {
          filters.push({ op: 'or', column: '', value: conditions });
          return chain;
        },
        order(column: string, opts?: { ascending?: boolean }) {
          orderBy = { column, ascending: opts?.ascending ?? true };
          return chain;
        },
        limit(n: number) {
          limitN = n;
          return chain;
        },
        range(from: number, to: number) {
          rangeFrom = from;
          rangeTo = to;
          return chain;
        },
        maybeSingle() {
          singleMode = 'maybeSingle';
          return chain;
        },
        single() {
          singleMode = 'single';
          return chain;
        },
        then(onFulfilled, onRejected) {
          const run = async () => {
            const failure = failures.get(table);
            if (failure) return { data: null, error: failure, count: null };
            if (mode === 'insert') {
              const store = tables[table] ?? (tables[table] = []);
              const added = insertRows.map((r) => ({ ...r }));
              store.push(...added);
              inserts.push({ table, rows: added });
              return { data: added, error: null, count: added.length };
            }
            if (mode === 'update') {
              if (updateFailure && updateFailure.table === table && updateFailure.predicate(patch)) {
                return { data: null, error: updateFailure.error, count: null };
              }
              const matched = filtered();
              for (const row of matched) Object.assign(row, patch);
              updates.push({ table, patch: { ...patch }, filters: [...filters] });
              return { data: matched, error: null, count: matched.length };
            }
            if (mode === 'delete') {
              const matched = filtered();
              tables[table] = rows().filter((row) => !matched.includes(row));
              deletes.push({ table, filters: [...filters] });
              return { data: matched, error: null, count: matched.length };
            }
            // select
            let result = filtered();
            if (orderBy) {
              result = [...result].sort((a, b) => {
                const c = compareValues(a[orderBy!.column], b[orderBy!.column]);
                return orderBy!.ascending ? c : -c;
              });
            }
            const totalCount = result.length;
            if (rangeFrom !== null && rangeTo !== null) result = result.slice(rangeFrom, rangeTo + 1);
            if (limitN !== null) result = result.slice(0, limitN);
            // WS3: project AFTER filtering/sorting/pagination
            // (count is pre-pagination, projection never changes
            // it). Insert/update/delete results are NOT projected
            // — they return the stored rows, as before.
            const projected = result.map((row) => projectRow(row, selectColumns));
            if (singleMode === 'maybeSingle') {
              if (projected.length === 0) return { data: null, error: null, count: wantCount ? 0 : null };
              if (projected.length > 1) {
                return {
                  data: null,
                  error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' },
                  count: null,
                };
              }
              return { data: projected[0]!, error: null, count: wantCount ? 1 : null };
            }
            if (singleMode === 'single') {
              if (projected.length !== 1) {
                return {
                  data: null,
                  error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' },
                  count: null,
                };
              }
              return { data: projected[0]!, error: null, count: wantCount ? 1 : null };
            }
            return { data: projected, error: null, count: wantCount ? totalCount : null };
          };
          return run().then(onFulfilled as never, onRejected as never);
        },
      };
      // upsert is a thin wrapper over insert for tests that use it
      // (conflict-replacement is NOT modelled — no test asserts it).
      (chain as unknown as Record<string, unknown>).upsert = (
        input: FakeRow | FakeRow[],
        _opts?: { onConflict?: string }
      ) => {
        mode = 'insert';
        insertRows = Array.isArray(input) ? input : [input];
        return chain;
      };
      return chain;
    },
  } as unknown as FakeSupabaseClient['client'];
  return client;
}
