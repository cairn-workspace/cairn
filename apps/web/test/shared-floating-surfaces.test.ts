import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB_SRC = resolve(import.meta.dirname, '../src');
const source = (file: string) => readFileSync(resolve(WEB_SRC, file), 'utf8');

describe('tray runner tile and search/settings overlays use shared primitives', () => {
  it('anchors the mention list on Popover and keeps it as narrow as the composer', () => {
    const mention = source('overlay/mention-inline.tsx');
    expect(mention).toContain('PopoverPrimitive.Positioner');
    expect(mention).toContain('max-w-(--anchor-width)');
  });

  it('portals the settings search results into the settings dialog and ignores exiting layers', () => {
    expect(source('components/settings/settings-search.tsx')).toContain(
      "closest<HTMLElement>('[role=\"dialog\"]')",
    );
    expect(source('settings/settings-page.tsx')).toContain(':not([data-closed])');
  });
});
