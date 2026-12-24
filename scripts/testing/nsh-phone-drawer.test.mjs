import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPhoneDrawerState,
  PHONE_DRAWER_DEFAULT_WIDTH_RATIO,
  resolvePhoneHomeChrome,
  resolvePhoneLeftEdgeGesture,
} from '../../apps/nsh/src/mobile/phone-drawer.ts';

test('iOS app opens on Coordinator root without footer Coordinator pill and with collapsible top-right search', () => {
  const chrome = resolvePhoneHomeChrome({
    initialRoute: 'coordinator',
    searchOpen: false,
    lowDiskBytes: 2 * 1024 * 1024 * 1024,
  });
  assert.equal(chrome.initialPage, 'coordinator');
  assert.equal(chrome.showCoordinatorFooterPill, false);
  assert.equal(chrome.searchMode, 'icon_button');
  assert.equal(chrome.lowDiskCleanupButtonMinPt, 44);

  const expanded = resolvePhoneHomeChrome({
    initialRoute: 'coordinator',
    searchOpen: true,
    lowDiskBytes: 2 * 1024 * 1024 * 1024,
  });
  assert.equal(expanded.searchMode, 'system_search_field');
});

test('left-edge pan opens drawer only on root page and yields to nav-back when deeper in stack', () => {
  assert.equal(resolvePhoneLeftEdgeGesture({ navDepth: 1, drawerOpen: false }), 'open_drawer');
  assert.equal(resolvePhoneLeftEdgeGesture({ navDepth: 2, drawerOpen: false }), 'nav_pop');
  assert.equal(resolvePhoneLeftEdgeGesture({ navDepth: 1, drawerOpen: true }), 'none');
});

test('floating drawer tracks finger pan progress and snaps open or closed cleanly', () => {
  assert.ok(PHONE_DRAWER_DEFAULT_WIDTH_RATIO > 0.7 && PHONE_DRAWER_DEFAULT_WIDTH_RATIO < 0.9);
  const drawer = createPhoneDrawerState({ viewportWidth: 390 });
  assert.equal(drawer.isOpen(), false);
  assert.equal(drawer.progress(), 0);

  // Dragging 45% of drawer width with low velocity snaps back closed
  drawer.beginPan();
  drawer.updatePan(drawer.drawerWidth() * 0.35);
  assert.ok(drawer.progress() > 0.3 && drawer.progress() < 0.4);
  drawer.endPan({ velocityX: 0 });
  assert.equal(drawer.isOpen(), false);
  assert.equal(drawer.progress(), 0);

  // Dragging >50% or fast flick right snaps open
  drawer.beginPan();
  drawer.updatePan(drawer.drawerWidth() * 0.25);
  drawer.endPan({ velocityX: 450 });
  assert.equal(drawer.isOpen(), true);
  assert.equal(drawer.progress(), 1);

  // Swiping left closes the drawer
  drawer.beginPan();
  drawer.updatePan(-drawer.drawerWidth() * 0.6);
  drawer.endPan({ velocityX: -300 });
  assert.equal(drawer.isOpen(), false);
  assert.equal(drawer.progress(), 0);
});
