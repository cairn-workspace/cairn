import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { settingsSectionTo } from '../src/settings/settings-href.js';

describe('SettingsDialog search onPick navigation (#5817)', () => {
  it('sectionRootHref clears ?item and ?tab while preserving unrelated query params', () => {
    const dest = settingsSectionTo('machines', '?item=m1&tab=logs&scenario=demo', '');
    expect(dest).toEqual({
      pathname: '/app/settings/machines',
      search: '?scenario=demo',
    });
  });

  it('navigates via sectionRootHref(pick.section) instead of hrefFor(pick.section) so cross-section search never restores stale subview params', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/settings/settings-page.tsx'), 'utf8');
    const onPickMatch = src.match(/onPick=\{\(pick\)\s*=>\s*\{[\s\S]*?\}\}/);
    expect(onPickMatch).not.toBeNull();
    const onPickBody = onPickMatch?.[0] ?? '';
    expect(onPickBody).toContain('navigate(sectionRootHref(pick.section), { replace: true });');
    expect(onPickBody).not.toContain('hrefFor(pick.section)');
  });
});
