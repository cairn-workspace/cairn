import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { analyzeFrameSequence } from './ui-flicker-detector.mjs';

function makeFrame(width, height, bgLuma, fillRects = []) {
  const pixels = new Uint8Array(width * height).fill(bgLuma);
  for (const { x, y, w, h, luma } of fillRects) {
    for (let row = y; row < Math.min(height, y + h); row += 1) {
      for (let col = x; col < Math.min(width, x + w); col += 1) {
        pixels[row * width + col] = luma;
      }
    }
  }
  return pixels;
}

describe('ui-flicker-detector', () => {
  it('passes clean streaming text append and subtle cursor blink without false positives', () => {
    const W = 40;
    const H = 20;
    const frames = [0, 1, 2, 3, 4, 5].map((i) => ({
      timestampMs: i * 100,
      width: W,
      height: H,
      pixels: makeFrame(W, H, 245, [
        { x: 2, y: 2, w: 30, h: 4, luma: 30 },
        { x: 2, y: 8, w: 6 + i * 4, h: 3, luma: 40 },
        ...(i % 2 === 0 ? [{ x: 8 + i * 4, y: 8, w: 1, h: 3, luma: 10 }] : []),
      ]),
    }));
    const report = analyzeFrameSequence(frames);
    assert.equal(report.ok, true);
    assert.deepEqual(report.emptyFlashFrames, []);
    assert.deepEqual(report.layoutJumpFrames, []);
  });

  it('fails on loading -> empty -> loaded flash-frame negative control', () => {
    const W = 40;
    const H = 20;
    const content = makeFrame(W, H, 245, [
      { x: 2, y: 2, w: 34, h: 6, luma: 30 },
      { x: 2, y: 10, w: 34, h: 6, luma: 50 },
    ]);
    const blank = makeFrame(W, H, 245, []);
    const report = analyzeFrameSequence([
      { timestampMs: 0, width: W, height: H, pixels: content },
      { timestampMs: 100, width: W, height: H, pixels: blank },
      { timestampMs: 200, width: W, height: H, pixels: content },
    ]);
    assert.equal(report.ok, false);
    assert.deepEqual(report.emptyFlashFrames, [1]);
    assert.ok(report.reasons.some((r) => r.includes('empty_flash_frame')));
  });

  it('fails on sudden layout-shift oscillation jump (A -> shifted B -> A) and allows monotonic thread switch', () => {
    const W = 40;
    const H = 20;
    const layoutA = makeFrame(W, H, 245, [{ x: 2, y: 2, w: 36, h: 8, luma: 25 }]);
    const layoutB = makeFrame(W, H, 245, [{ x: 2, y: 11, w: 36, h: 8, luma: 25 }]);

    const flicker = analyzeFrameSequence([
      { timestampMs: 0, width: W, height: H, pixels: layoutA },
      { timestampMs: 100, width: W, height: H, pixels: layoutB },
      { timestampMs: 200, width: W, height: H, pixels: layoutA },
    ]);
    assert.equal(flicker.ok, false);
    assert.deepEqual(flicker.layoutJumpFrames, [1]);

    const cleanSwitch = analyzeFrameSequence([
      { timestampMs: 0, width: W, height: H, pixels: layoutA },
      { timestampMs: 100, width: W, height: H, pixels: layoutB },
      { timestampMs: 200, width: W, height: H, pixels: layoutB },
    ]);
    assert.equal(cleanSwitch.ok, true);
  });
});
