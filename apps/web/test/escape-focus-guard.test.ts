import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, test } from 'vitest';
import { KEYMAP } from '../src/keymap/bindings.js';

const WEB = join(import.meta.dirname, '..');
const SRC = join(WEB, 'src');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const escapeCommands = Object.entries(KEYMAP)
  .filter(([, binding]) => (binding.keys as readonly string[]).includes('Escape'))
  .map(([id]) => id.replace('.', '\\.'));

const HANDLES_ESCAPE = new RegExp(
  [
    `['"]Escape['"]`,
    'escape-key',
    'onEscapeKeyDown',
    'onEscapeWhileNested',
    `useKeyCommand\\(\\s*['"](?:${escapeCommands.join('|')})['"]`,
    'useArtifactEscape\\(',
  ].join('|'),
);
const USES_PRIMITIVE = /hooks\/focus-return|useArtifactEscape\(/;
const SURVIVES = 'the focused element stays mounted; Escape only changes its value or state';
const LAYER = 'a Base UI layer: it returns focus to its trigger itself';
const EXEMPT: Record<string, string> = {
  'board/artifact/viewers/media-lightbox.tsx': LAYER,
  'board/made-search.tsx': 'its parent board/work-panel.tsx runs useFocusReturn on the search toggle',
  'board/sidebar.tsx': 'sidebar.cancelDrag drops the lifted row back; the row keeps focus',
  'board/tasks-panel.tsx': 'tasks.clearPicks only clears the selection; rows keep focus',
  'chief/composer-model-chip.tsx': `${LAYER}; stepping back a column is refocused by chief/model-panes.tsx`,
  'chief/composer-surface.tsx': SURVIVES,
  'chief/selection-reply.tsx': 'its opener is a text selection, not a control',
  'components/chat/chat-chart.tsx': SURVIVES,
  'components/filter-picker.tsx': LAYER,
  'components/settings/settings-search.tsx': 'the input stays mounted and Escape hands focus to its dialog on purpose',
  'components/ui/alert-dialog-shell.tsx': LAYER,
  'components/ui/dialog-shell.tsx': 'DialogShell restores focus to the element focused before it opened',
  'components/ui/tooltip.tsx': 'a tooltip is a hint, not a layer; it holds no focus',
  'keymap/bindings.ts': 'the key table, not a handler',
  'overlay/completion.ts': SURVIVES,
  'overlay/composer-wire.ts': SURVIVES,
  'overlay/route-dialog.tsx': LAYER,
  'pages/project-settings-page.tsx': SURVIVES,
  'pointer-focus.ts': 'lists Escape as a key that does not turn on focus rings',
  'resources/mcp-connector-dialog.tsx': LAYER,
  'resources/provider-editors.tsx': SURVIVES,
  'settings/settings-page.tsx': LAYER,
};

const sources = walk(SRC)
  .filter((path) => /\.tsx?$/.test(path))
  .map((path) => ({ path: relative(SRC, path), text: readFileSync(path, 'utf8') }));
const handlers = sources.filter(({ text }) => HANDLES_ESCAPE.test(text));

test('every component that handles Escape returns focus through hooks/focus-return.ts or says why not', () => {
  const unaccounted = handlers
    .filter(({ path, text }) => !USES_PRIMITIVE.test(text) && !(path in EXEMPT))
    .map(({ path }) => path);
  expect(unaccounted, 'use useFocusReturn / returnFocusAfterUnmount, or add the file to EXEMPT with a reason').toEqual([]);
});

test('the exemption list names only files that still handle Escape without the primitive', () => {
  const stale = Object.keys(EXEMPT).filter((path) => {
    const file = handlers.find((handler) => handler.path === path);
    return file === undefined || USES_PRIMITIVE.test(file.text);
  });
  expect(stale).toEqual([]);
});
