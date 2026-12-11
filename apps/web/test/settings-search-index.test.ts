import { describe, expect, it } from 'vitest';
import { SETTINGS_SECTION_IDS } from '../src/settings/settings-href.js';
import { SETTINGS_ROW_INDEX } from '../src/settings/settings-index.js';

function matches(needle: string): string[] {
  const q = needle.trim().toLowerCase();
  return SETTINGS_ROW_INDEX.filter(
    (entry) =>
      entry.label.toLowerCase().includes(q) ||
      (entry.keywords ?? []).some((word) => word.toLowerCase().includes(q)),
  ).map((entry) => entry.section);
}

describe('UI-04 settings search row index coverage', () => {
  it('indexes rows for every settings section and matches common provider/tool queries like claude', () => {
    const indexedSections = new Set(SETTINGS_ROW_INDEX.map((entry) => entry.section));
    for (const id of SETTINGS_SECTION_IDS) {
      expect(indexedSections.has(id), `missing settings index rows for section "${id}"`).toBe(true);
    }
    expect(matches('claude')).toContain('routing');
    expect(matches('anthropic')).toContain('routing');
    expect(matches('tailscale')).toEqual(expect.arrayContaining(['machines', 'remote']));
    expect(matches('mcp')).toContain('mcp');
    expect(matches('slack')).toContain('im');
    expect(matches('wechat')).toContain('im');
    expect(matches('password')).toContain('remote');
    expect(matches('backup')).toEqual([]);
    expect(matches('theme')).toContain('account');
  });
});
