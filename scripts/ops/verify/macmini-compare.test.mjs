import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSwiftCompareStitchScript,
  buildSwiftFlickerProbeScript,
  buildSwiftSckRecorderSource,
  buildSwiftUnionWindowDetectorScript,
  evaluateCompareResult,
  evaluateFlickerProbeBuffer,
} from './macmini-compare.mjs';

test('buildSwiftUnionWindowDetectorScript computes bounding union of pidSet app/popup windows', () => {
  const script = buildSwiftUnionWindowDetectorScript();
  assert.match(script, /CGWindowListCopyWindowInfo/);
  assert.match(script, /layer < 0 \|\| layer > 103/);
  assert.match(script, /minX\s*=\s*min\(/);
  assert.match(script, /maxY\s*=\s*max\(/);
  assert.match(script, /width >= 40 && height >= 40/);
  assert.match(script, /CGMainDisplayID/);
});

test('buildSwiftSckRecorderSource uses ScreenCaptureKit app-filtered SCContentFilter and AVAssetWriter with frame-0 handshake', () => {
  const source = buildSwiftSckRecorderSource();
  assert.match(source, /import ScreenCaptureKit/);
  assert.match(source, /SCContentFilter\(display: display, including: matchingApps/);
  assert.match(source, /AVAssetWriter/);
  assert.match(source, /recording-started/);
  assert.match(source, /recording-stopped/);
  assert.match(source, /test-done\.json/);
  assert.doesNotMatch(source, /screencapture/);
  assert.doesNotMatch(source, /avconvert/);
  assert.doesNotMatch(source, /ffmpeg/);
});

test('buildSwiftFlickerProbeScript extracts 160x90 grayscale raw frames via AVFoundation without ffmpeg', () => {
  const script = buildSwiftFlickerProbeScript();
  assert.match(script, /AVAssetImageGenerator/);
  assert.match(script, /CGColorSpaceCreateDeviceGray/);
  assert.match(script, /flicker-probe\.raw|argv/);
  assert.doesNotMatch(script, /ffmpeg/);
});

test('buildSwiftCompareStitchScript computes diffPct and renders labeled side-by-side PNG and MP4', () => {
  const script = buildSwiftCompareStitchScript();
  assert.match(script, /BEFORE/);
  assert.match(script, /AFTER/);
  assert.match(script, /diff=/);
  assert.match(script, /AVMutableComposition/);
  assert.match(script, /AVMutableVideoComposition/);
  assert.match(script, /AVAssetExportSession/);
  assert.match(script, /compare-before-after\.mp4/);
  assert.doesNotMatch(script, /ffmpeg/);
});

test('evaluateFlickerProbeBuffer delegates to ui-flicker-detector and catches empty flash / layout jump', () => {
  const w = 16;
  const h = 10;
  const size = w * h;
  const makeFrame = (bg, fgRect) => {
    const buf = Buffer.alloc(size, bg);
    if (fgRect) {
      for (let y = fgRect.y; y < fgRect.y + fgRect.h; y += 1) {
        for (let x = fgRect.x; x < fgRect.x + fgRect.w; x += 1) {
          buf[y * w + x] = fgRect.color;
        }
      }
    }
    return buf;
  };

  const smooth = Buffer.concat([
    makeFrame(240, { x: 1, y: 1, w: 6, h: 4, color: 30 }),
    makeFrame(240, { x: 1, y: 1, w: 7, h: 4, color: 30 }),
    makeFrame(240, { x: 1, y: 1, w: 8, h: 4, color: 30 }),
  ]);
  const smoothRes = evaluateFlickerProbeBuffer(smooth, { width: w, height: h, fps: 6 });
  assert.equal(smoothRes.ok, true);
  assert.equal(smoothRes.frameCount, 3);

  const flash = Buffer.concat([
    makeFrame(240, { x: 1, y: 1, w: 8, h: 5, color: 30 }),
    makeFrame(240, null),
    makeFrame(240, { x: 1, y: 1, w: 8, h: 5, color: 30 }),
  ]);
  const flashRes = evaluateFlickerProbeBuffer(flash, { width: w, height: h, fps: 6 });
  assert.equal(flashRes.ok, false);
  assert.ok(flashRes.emptyFlashFrames.includes(1));

  const jump = Buffer.concat([
    makeFrame(240, { x: 0, y: 0, w: 12, h: 4, color: 30 }),
    makeFrame(240, { x: 0, y: 6, w: 12, h: 4, color: 30 }),
    makeFrame(240, { x: 0, y: 0, w: 12, h: 4, color: 30 }),
  ]);
  const jumpRes = evaluateFlickerProbeBuffer(jump, { width: w, height: h, fps: 6 });
  assert.equal(jumpRes.ok, false);
  assert.ok(jumpRes.layoutJumpFrames.includes(1));
});

test('evaluateCompareResult enforces maxDiffPct > 0 and after flicker pass unless explicitly bypassed', () => {
  const zeroSummary = {
    maxDiffPct: 0,
    steps: [{ stepId: '01-home', diffPct: 0 }],
  };
  const changedSummary = {
    maxDiffPct: 4.25,
    steps: [{ stepId: '01-home', diffPct: 4.25 }],
  };
  const flickerOk = { ok: true, reasons: [] };
  const flickerBad = { ok: false, reasons: ['empty_flash_frame:index=1,t=167ms'] };

  assert.throws(
    () => evaluateCompareResult({ summary: zeroSummary, afterFlicker: flickerOk }),
    /maxDiffPct=0%/,
  );
  assert.deepEqual(
    evaluateCompareResult({
      summary: zeroSummary,
      afterFlicker: flickerOk,
      allowZeroDiff: true,
    }).ok,
    true,
  );
  assert.deepEqual(
    evaluateCompareResult({
      summary: zeroSummary,
      afterFlicker: flickerOk,
      newSurface: true,
    }).ok,
    true,
  );
  assert.throws(
    () => evaluateCompareResult({ summary: changedSummary, afterFlicker: flickerBad }),
    /empty_flash_frame/,
  );
  assert.equal(
    evaluateCompareResult({
      summary: changedSummary,
      afterFlicker: flickerBad,
      allowFlicker: true,
    }).ok,
    true,
  );
  assert.equal(
    evaluateCompareResult({ summary: changedSummary, afterFlicker: flickerOk }).ok,
    true,
  );
});
