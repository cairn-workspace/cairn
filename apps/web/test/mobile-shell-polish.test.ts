import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

describe('UI-12 mobile shell polish and 44px settings tabs', () => {
  test('removes duplicate mobile top-right tasks button, adds 44px settings tabs, and updates C13 spec', () => {
    const narrowSrc = readFileSync(
      resolve(import.meta.dirname, '../src/board/narrow-chrome.tsx'),
      'utf8',
    );
    expect(narrowSrc).not.toContain('tasks-toggle');
    expect(narrowSrc).not.toContain('NeedsYouCount');

    const settingsNavSrc = readFileSync(
      resolve(import.meta.dirname, '../src/components/settings/settings-nav.tsx'),
      'utf8',
    );
    expect(settingsNavSrc).toContain('min-h-11 flex-none items-center gap-1');
    expect(settingsNavSrc).toContain('min-h-11 flex-none items-center gap-1.5');

    const conversationDoc = readFileSync(
      resolve(import.meta.dirname, '../../../apps/web/design/surfaces/conversation.md'),
      'utf8',
    );
    expect(conversationDoc).not.toContain('floats three controls at the top');
  });
});
