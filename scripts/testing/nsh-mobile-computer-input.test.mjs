import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  clampZoomScale,
  classifyTouchGesture,
  computeMobileScreenLayout,
  computePinchZoomTransform,
  computeTerminalMobileFontSize,
  MOBILE_KEY_ROW_KEYS,
  resolveMobileKeySequence,
  screenPointToCanvasPoint,
} from '../../apps/nsh/src/lib/mobile-computer-input.ts';

test('pinch-to-zoom clamps scale to [1, 4] and anchors pan within canvas bounds', () => {
  assert.equal(clampZoomScale(0.5), 1);
  assert.equal(clampZoomScale(2.5), 2.5);
  assert.equal(clampZoomScale(8), 4);

  const zoomed = computePinchZoomTransform({
    currentScale: 1,
    currentTx: 0,
    currentTy: 0,
    pinchRatio: 2,
    focalX: 200,
    focalY: 100,
    viewportWidth: 400,
    viewportHeight: 200,
  });
  assert.equal(zoomed.scale, 2);
  assert.equal(zoomed.tx, 0);
  assert.equal(zoomed.ty, 0);

  const reset = computePinchZoomTransform({
    currentScale: 2,
    currentTx: -120,
    currentTy: -50,
    pinchRatio: 0.4,
    focalX: 200,
    focalY: 100,
    viewportWidth: 400,
    viewportHeight: 200,
  });
  assert.equal(reset.scale, 1);
  assert.equal(reset.tx, 0);
  assert.equal(reset.ty, 0);
});

test('maps touch coordinates accurately into remote screen coordinates', () => {
  const pt = screenPointToCanvasPoint({
    clientX: 250,
    clientY: 150,
    boxLeft: 50,
    boxTop: 50,
    boxWidth: 400,
    boxHeight: 200,
    remoteWidth: 1920,
    remoteHeight: 1080,
  });
  assert.deepEqual(pt, { x: 960, y: 540 });
});

test('classifies 1-finger tap, long-press, pan, 2-finger pinch, and 2-finger scroll', () => {
  assert.equal(
    classifyTouchGesture({ fingerCount: 1, durationMs: 120, movePx: 4, pinchRatio: 1, scale: 1 }),
    'tap',
  );
  assert.equal(
    classifyTouchGesture({ fingerCount: 1, durationMs: 520, movePx: 5, pinchRatio: 1, scale: 1 }),
    'long_press',
  );
  assert.equal(
    classifyTouchGesture({ fingerCount: 1, durationMs: 250, movePx: 40, pinchRatio: 1, scale: 2 }),
    'pan',
  );
  assert.equal(
    classifyTouchGesture({
      fingerCount: 2,
      durationMs: 200,
      movePx: 30,
      pinchRatio: 1.35,
      scale: 1,
    }),
    'pinch',
  );
  assert.equal(
    classifyTouchGesture({
      fingerCount: 2,
      durationMs: 200,
      movePx: 35,
      pinchRatio: 1.01,
      scale: 1,
    }),
    'scroll',
  );
});

test('computes landscape recommendation for tall phone viewing wide desktop', () => {
  const portrait = computeMobileScreenLayout({
    viewportWidth: 390,
    viewportHeight: 844,
    remoteWidth: 1920,
    remoteHeight: 1080,
  });
  assert.equal(portrait.suggestLandscape, true);
  assert.equal(portrait.fitWidth, 390);
  assert.equal(portrait.fitHeight, 219);

  const landscape = computeMobileScreenLayout({
    viewportWidth: 844,
    viewportHeight: 390,
    remoteWidth: 1920,
    remoteHeight: 1080,
  });
  assert.equal(landscape.suggestLandscape, false);
  assert.equal(landscape.fitHeight, 390);
});

test('provides runner terminal key row (Esc, Tab, Ctrl, arrows), Ctrl+C sequence, and 80-col sizing', () => {
  const ids = MOBILE_KEY_ROW_KEYS.map((k) => k.id);
  for (const required of [
    'Escape',
    'Tab',
    'Control',
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
  ]) {
    assert.ok(ids.includes(required), `missing key ${required}`);
  }
  assert.equal(resolveMobileKeySequence('Escape'), '\x1b');
  assert.equal(resolveMobileKeySequence('ArrowUp'), '\x1b[A');
  assert.equal(resolveMobileKeySequence('c', { ctrl: true }), '\x03');

  const phonePortrait = computeTerminalMobileFontSize(390, 80);
  assert.equal(phonePortrait.fontSizePx, 10);
  assert.equal(phonePortrait.wrapLines, true);

  const phoneLandscape = computeTerminalMobileFontSize(844, 80);
  assert.ok(phoneLandscape.fontSizePx >= 12);
  assert.equal(phoneLandscape.wrapLines, false);
});

test('computer-viewer-html and desktop-screen-script include touch-action, pinch-to-zoom, soft keyboard, and coarse-pointer key row', () => {
  const htmlSrc = readFileSync('apps/nsh/src/lib/computer-viewer-html.ts', 'utf8');
  const scriptSrc = readFileSync('apps/nsh/src/lib/desktop-screen-script.ts', 'utf8');
  assert.ok(htmlSrc.includes('touch-action: none'));
  assert.ok(htmlSrc.includes('id="touch-keys"'));
  assert.ok(htmlSrc.includes('pointer: coarse'));
  assert.ok(scriptSrc.includes('touchstart'));
  assert.ok(scriptSrc.includes('touchmove'));
});
