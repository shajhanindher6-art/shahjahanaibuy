/**
 * Phase 2 — spec value validation (lib/spec-templates.ts).
 *
 * A unit-bearing template key is a measurement: its value must
 * contain a number. A qualitative-only value for such a key is
 * skipped with a reason, never stored as if it were a measurement.
 * Keys without declared units (processor, OS, …) stay free text.
 */
import { describe, expect, it } from 'vitest';
import { validateSpecEntries } from '@/lib/spec-templates';

describe('validateSpecEntries — value must be a measurement for unit keys', () => {
  it('accepts a numeric value with its unit', () => {
    const result = validateSpecEntries('laptop', [{ key: 'ram', value: '16 GB' }]);
    expect(result.valid).toBe(true);
    expect(result.validEntries).toHaveLength(1);
  });

  it('accepts a bare number when the unit is stored separately', () => {
    const result = validateSpecEntries('laptop', [{ key: 'ram', value: '16', unit: 'GB' }]);
    expect(result.valid).toBe(true);
  });

  it('accepts a number word (normalized before the check)', () => {
    const result = validateSpecEntries('laptop', [{ key: 'ram', value: 'sixteen GB' }]);
    expect(result.valid).toBe(true);
    expect(result.validEntries[0].value).toBe('16 GB');
  });

  it('accepts a value with a number and extra words', () => {
    const result = validateSpecEntries('laptop', [{ key: 'display', value: '6.1 inch OLED' }]);
    expect(result.valid).toBe(true);
  });

  it('rejects a qualitative-only value for a unit key (banana for RAM)', () => {
    const result = validateSpecEntries('laptop', [{ key: 'ram', value: 'banana' }]);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('no number');
    expect(result.validEntries).toHaveLength(0);
  });

  it('rejects a qualitative-only display value (OLED has no size)', () => {
    const result = validateSpecEntries('laptop', [{ key: 'display', value: 'OLED' }]);
    expect(result.valid).toBe(false);
    expect(result.errors[0]).toContain('no number');
  });

  it('does not check free-text keys (processor M4 stays valid)', () => {
    const result = validateSpecEntries('laptop', [{ key: 'processor', value: 'M4' }]);
    expect(result.valid).toBe(true);
  });

  it('skips only the bad entry and keeps the good ones', () => {
    const result = validateSpecEntries('laptop', [
      { key: 'ram', value: 'banana' },
      { key: 'storage', value: '512 GB' },
    ]);
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.validEntries).toHaveLength(1);
    expect(result.validEntries[0].key).toBe('storage');
  });
});
