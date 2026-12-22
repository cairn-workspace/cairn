import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const APP = join(dirname(fileURLToPath(import.meta.url)), '../../apps/nsh');
const SHARED = new Set(['src/ui/surface-tokens.ts', 'src/ui/floating-primitives.tsx']);
const HAND_DRAWN = [
  ['shadow', /(?<![\w-])shadow-(?:xs|sm|md|lg|xl|2xl)\b/],
  ['glass', /\bglassEffect\b/],
  ['popup window', /kind="popup"/],
  ['press scale', /\bactive:scale-/],
  ['copy button', /<Icon\b[^>]*name="copy"/],
];

function violations(source) {
  return HAND_DRAWN.filter(([, pattern]) => pattern.test(source)).map(([name]) => name);
}

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.') || entry.name === 'target') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') ? [path] : [];
  });
}

test('shadow, glass, popup windows, press effects and copy buttons come from the shared nsh surfaces', () => {
  const files = sources(APP);
  assert.ok(files.length > 20);
  const found = files
    .map((path) => [relative(APP, path), violations(readFileSync(path, 'utf8'))])
    .filter(([path, names]) => !SHARED.has(path) && names.length > 0);
  assert.deepEqual(found, []);
});

test('the composer keeps its glass and nothing opaque sits behind it', () => {
  const pane = readFileSync(join(APP, 'src/components/ConversationPane.tsx'), 'utf8');
  const tokens = readFileSync(join(APP, 'src/ui/surface-tokens.ts'), 'utf8');
  assert.match(tokens, /composer: isMac\s*\? \{ glassEffect: "regular(?: interactive)?"/);
  const dock = pane.slice(
    pane.indexOf('composerHeight.set('),
    pane.indexOf('testID="composer-bar"'),
  );
  assert.ok(dock.length > 0);
  assert.match(dock, /preset="composer"/);
  assert.doesNotMatch(dock.slice(0, dock.indexOf('>') + 400), /bg-background/);
});

test('popovers, menus and sheets put a fill over their glass', () => {
  const tokens = readFileSync(join(APP, 'src/ui/surface-tokens.ts'), 'utf8');
  const cases = tokens.slice(tokens.indexOf('case "popover":'));
  assert.match(
    cases,
    /^case "popover":\s*case "menu":\s*case "sheet":\s*return isMac \? "overflow-hidden bg-popover\/80"/,
  );
});

test('every page scrolls under one shared top bar, whose fade lives in one file', () => {
  const pages = sources(APP).filter((path) => !path.endsWith('src/ui/top-bar.tsx'));
  const own = pages.filter((path) =>
    /<TitleBar class="h-\[52px\] w-full|_EDGE_FADE\b/.test(readFileSync(path, 'utf8')),
  );
  assert.deepEqual(
    own.map((path) => relative(APP, path)),
    [],
  );
  for (const page of ['ConversationPane', 'Sidebar', 'SettingsWindow', 'RightPanel']) {
    assert.match(readFileSync(join(APP, `src/components/${page}.tsx`), 'utf8'), /<TopBarScroll/);
  }
});

test('a choice from a list opens from PopUpButton', () => {
  const own = sources(APP).filter((path) =>
    /<Button\b(?:(?!<\/Button>)[\s\S])*?openNativeMenu\((?:(?!<\/Button>)[\s\S])*?\bchecked:/.test(
      readFileSync(path, 'utf8'),
    ),
  );
  assert.deepEqual(
    own.map((path) => relative(APP, path)),
    [],
  );
});

test('text fields share one skin', () => {
  const own = sources(APP).filter((path) =>
    /<Input\b(?:(?!\/>)[\s\S])*?class="[^"]*\bborder\b[^"]*\bbg-background\b/.test(
      readFileSync(path, 'utf8'),
    ),
  );
  assert.deepEqual(
    own.map((path) => relative(APP, path)),
    [],
  );
});

test('buttons have one skin', () => {
  const skins = sources(APP).filter((path) =>
    /function (?!CopyButton|MacButton|PopUpButton)\w*(?:SheetButton|PrimaryButton|PrimaryPill)\b|\b(?:bg|border)-button\b/.test(
      readFileSync(path, 'utf8'),
    ),
  );
  assert.deepEqual(
    skins.map((path) => relative(APP, path)),
    [],
  );
});

test('dialogs share the FormSheet shell', () => {
  const own = sources(APP).filter(
    (path) =>
      !path.endsWith('src/ui/settings-parts.tsx') && /<Dialog\b/.test(readFileSync(path, 'utf8')),
  );
  assert.deepEqual(
    own.map((path) => relative(APP, path)),
    [],
  );
});

test('each hand-drawn effect is recognised', () => {
  assert.deepEqual(violations('class="rounded-2xl shadow-2xl"'), ['shadow']);
  assert.deepEqual(violations('style={{ glassEffect: "regular" }}'), ['glass']);
  assert.deepEqual(violations('<Window kind="popup" />'), ['popup window']);
  assert.deepEqual(violations('class="active:scale-[0.97]"'), ['press scale']);
  assert.deepEqual(violations('<Icon name="copy" size={13} />'), ['copy button']);
  assert.deepEqual(violations('class="bg-card"'), []);
});
