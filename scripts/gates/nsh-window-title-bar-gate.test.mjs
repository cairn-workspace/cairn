import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('App.tsx and SettingsWindow.tsx use desktopWindowTitleBar instead of unconditional controlsOffset', () => {
  const appSource = readFileSync(resolve(repoRoot, 'apps/nsh/App.tsx'), 'utf8');
  const settingsSource = readFileSync(
    resolve(repoRoot, 'apps/nsh/src/features/settings/SettingsWindow.tsx'),
    'utf8',
  );

  assert.match(appSource, /titleBar=\{desktopWindowTitleBar\(platform\.os\)\}/);
  assert.doesNotMatch(appSource, /controlsOffset:\s*\{/);

  assert.match(settingsSource, /titleBar=\{desktopWindowTitleBar\(currentPlatformOs\(\)\)\}/);
  assert.doesNotMatch(settingsSource, /controlsOffset:\s*\{/);
});
