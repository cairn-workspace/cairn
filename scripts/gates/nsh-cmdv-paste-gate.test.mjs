import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const APP = join(dirname(fileURLToPath(import.meta.url)), '../../apps/nsh');
const appSource = readFileSync(join(APP, 'App.tsx'), 'utf8');
const shortcutSource = readFileSync(join(APP, 'src/lib/window-shortcuts.ts'), 'utf8');

test('App.tsx binds global mod+v with when: "notEditing" so focused inputs keep native paste', () => {
  assert.doesNotMatch(
    appSource,
    /keymap\.bind\(\s*\{\s*"mod\+v"[\s\S]*?\}\s*,\s*\{\s*when:\s*"always"/,
  );
  assert.match(
    appSource,
    /keymap\.bind\(\s*\{\s*"mod\+v"[\s\S]*?\}\s*,\s*\{\s*when:\s*"notEditing"\s*\}\s*\)/,
  );
});

test('window-shortcuts.ts reads ClipboardImage.url for unfocused image paste', () => {
  assert.match(shortcutSource, /img\.url\s*\?\?\s*img\.uri/);
});
