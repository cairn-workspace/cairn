import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { FEATURES, pagesOf, pathTo } from '../../apps/nsh/feature-map/map.ts';

const APP = join(dirname(fileURLToPath(import.meta.url)), '../../apps/nsh');
const FEATURES_DIR = join(APP, 'src/features');
const PLACE = /testID="([a-z0-9-]+-(?:sheet|popover|page|palette|overlay))"/g;

const HOW = 'Add it to apps/nsh/feature-map/map.ts: the steps that lead there and how to use it.';

export function placesOf(source) {
  return [...source.matchAll(PLACE)].map((match) => match[1]);
}

export function unlisted(names, features) {
  const listed = new Set(
    features.flatMap((feature) => [
      feature.shows,
      ...(feature.also ?? []),
      ...(feature.optional ?? []),
      ...(feature.whileDragging ?? []),
    ]),
  );
  return names.filter((name) => !listed.has(name));
}

const files = readdirSync(FEATURES_DIR, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && e.name.endsWith('.tsx') && !e.name.endsWith('.mobile.tsx'))
  .map((e) => join(e.parentPath, e.name));

test('every page, sheet and popover of the native client is in the feature map', () => {
  const places = files.flatMap((full) => placesOf(readFileSync(full, 'utf8')));
  assert.ok(places.length > 20);
  assert.deepEqual(unlisted([...new Set(places)], FEATURES), [], HOW);
});

test('every settings page is in the feature map', () => {
  const types = readFileSync(join(APP, 'src/api/types.ts'), 'utf8');
  const union = types.slice(types.indexOf('export type SettingsSectionId ='));
  const sections = [...union.slice(0, union.indexOf(';')).matchAll(/"([a-z-]+)"/g)].map(
    (m) => m[1],
  );
  const window = readFileSync(join(FEATURES_DIR, 'settings/SettingsWindow.tsx'), 'utf8');
  const shown = sections.filter((id) => window.includes(`props.section === "${id}"`));
  assert.ok(shown.length > 10);
  const ids = new Set(FEATURES.map((feature) => feature.id));
  assert.deepEqual(
    shown.filter((id) => !ids.has(`settings-${id}`)),
    [],
    HOW,
  );
});

test('the map names each feature once and only files that exist', () => {
  assert.equal(new Set(FEATURES.map((feature) => feature.id)).size, FEATURES.length);
  for (const feature of FEATURES) {
    pathTo(feature.id);
    assert.ok(feature.use.length > 0, feature.id);
    for (const file of feature.code)
      assert.ok(existsSync(join(APP, file)), `${feature.id}: ${file}`);
  }
});

test('a new sheet that nobody listed is reported', () => {
  assert.deepEqual(unlisted(placesOf('<FormSheet testID="invite-friend-sheet" />'), FEATURES), [
    'invite-friend-sheet',
  ]);
});

test('a change is shown on the pages it touches, and shared code on the pages everyone sees', () => {
  assert.deepEqual(
    pagesOf(['apps/nsh/src/features/shell/SignInForm.tsx', 'apps/server/src/app.ts']),
    [
      ...FEATURES.filter((one) => one.code.includes('src/features/shell/SignInForm.tsx')).map(
        (one) => one.id,
      ),
    ],
  );
  assert.deepEqual(pagesOf(['apps/nsh/src/ui/a-new-shared-part.tsx']), [
    'coordinator',
    'settings-general',
  ]);
  assert.deepEqual(pagesOf(['apps/nsh/AGENTS.md', 'docs/README.md']), []);
});
