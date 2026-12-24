import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DESKTOP_TITLE_BAR_HEIGHT,
  desktopWindowTitleBar,
  MACOS_TRAFFIC_LIGHT_OFFSET,
} from '../../apps/nsh/src/ui/window-title-bar.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('desktopWindowTitleBar preserves macOS traffic-light offset and omits controlsOffset on Windows and Linux', () => {
  assert.deepEqual(desktopWindowTitleBar('macos'), {
    style: 'hidden',
    height: DESKTOP_TITLE_BAR_HEIGHT,
    controlsOffset: MACOS_TRAFFIC_LIGHT_OFFSET,
  });

  const winTitleBar = desktopWindowTitleBar('windows');
  assert.deepEqual(winTitleBar, {
    style: 'hidden',
    height: 52,
  });
  assert.equal('controlsOffset' in winTitleBar, false);

  const linuxTitleBar = desktopWindowTitleBar('linux');
  assert.deepEqual(linuxTitleBar, {
    style: 'hidden',
    height: 52,
  });
  assert.equal('controlsOffset' in linuxTitleBar, false);
});

test('App.tsx and SettingsWindow.tsx use desktopWindowTitleBar instead of unconditional controlsOffset', () => {
  const appSource = readFileSync(resolve(repoRoot, 'apps/nsh/App.tsx'), 'utf8');
  const settingsSource = readFileSync(
    resolve(repoRoot, 'apps/nsh/src/components/SettingsWindow.tsx'),
    'utf8',
  );

  assert.match(appSource, /titleBar=\{desktopWindowTitleBar\(platform\.os\)\}/);
  assert.doesNotMatch(appSource, /controlsOffset:\s*\{/);

  assert.match(settingsSource, /titleBar=\{desktopWindowTitleBar\(platform\.os\)\}/);
  assert.doesNotMatch(settingsSource, /controlsOffset:\s*\{/);
});
