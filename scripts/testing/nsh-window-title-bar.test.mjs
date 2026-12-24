import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DESKTOP_TITLE_BAR_HEIGHT,
  desktopWindowTitleBar,
  MACOS_TRAFFIC_LIGHT_OFFSET,
} from '../../apps/nsh/src/ui/window-title-bar.ts';

test('desktopWindowTitleBar preserves macOS traffic-light offset and omits controlsOffset on Windows and Linux', () => {
  const macTitleBar = desktopWindowTitleBar('macos');
  assert.deepEqual(macTitleBar, {
    style: 'hidden',
    height: DESKTOP_TITLE_BAR_HEIGHT,
    controlsOffset: MACOS_TRAFFIC_LIGHT_OFFSET,
  });
  assert.notEqual(macTitleBar.controlsOffset, MACOS_TRAFFIC_LIGHT_OFFSET);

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
