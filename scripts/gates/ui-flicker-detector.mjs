#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function estimateBackgroundLuma(pixels) {
  const buckets = new Uint32Array(32);
  for (let i = 0; i < pixels.length; i += 1) {
    buckets[pixels[i] >> 3] += 1;
  }
  let bestBucket = 0;
  let bestCount = 0;
  for (let b = 0; b < 32; b += 1) {
    if (buckets[b] > bestCount) {
      bestCount = buckets[b];
      bestBucket = b;
    }
  }
  return bestBucket * 8 + 4;
}

function contentCoverageRatio(pixels, bgDeltaThreshold) {
  if (!pixels || pixels.length === 0) return 0;
  const bg = estimateBackgroundLuma(pixels);
  let nonBg = 0;
  for (let i = 0; i < pixels.length; i += 1) {
    if (Math.abs(pixels[i] - bg) > bgDeltaThreshold) nonBg += 1;
  }
  return nonBg / pixels.length;
}

function frameNormalizedMad(a, b) {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / (len * 255);
}

export function analyzeFrameSequence(frames, opts = {}) {
  const bgDeltaThreshold = opts.bgDeltaThreshold ?? 18;
  const minContentCoverage = opts.minContentCoverage ?? 0.05;
  const maxEmptyCoverage = opts.maxEmptyCoverage ?? 0.015;
  const layoutJumpMad = opts.layoutJumpMad ?? 0.12;
  const snapBackMad = opts.snapBackMad ?? 0.04;

  const coverages = frames.map((f) => contentCoverageRatio(f.pixels, bgDeltaThreshold));
  const emptyFlashFrames = [];
  const layoutJumpFrames = [];
  let maxConsecutiveDiff = 0;

  for (let i = 1; i < frames.length; i += 1) {
    const diff = frameNormalizedMad(frames[i - 1].pixels, frames[i].pixels);
    if (diff > maxConsecutiveDiff) maxConsecutiveDiff = diff;
  }

  for (let i = 1; i < frames.length - 1; i += 1) {
    const prevCov = coverages[i - 1];
    const curCov = coverages[i];
    const nextCov = coverages[i + 1];
    if (
      prevCov >= minContentCoverage &&
      curCov <= maxEmptyCoverage &&
      nextCov >= minContentCoverage
    ) {
      emptyFlashFrames.push(i);
      continue;
    }
    const diffIn = frameNormalizedMad(frames[i - 1].pixels, frames[i].pixels);
    const diffOut = frameNormalizedMad(frames[i].pixels, frames[i + 1].pixels);
    const snapDiff = frameNormalizedMad(frames[i - 1].pixels, frames[i + 1].pixels);
    if (diffIn >= layoutJumpMad && diffOut >= layoutJumpMad && snapDiff <= snapBackMad) {
      layoutJumpFrames.push(i);
    }
  }

  const reasons = [];
  for (const idx of emptyFlashFrames) {
    reasons.push(`empty_flash_frame:index=${idx},t=${frames[idx].timestampMs}ms`);
  }
  for (const idx of layoutJumpFrames) {
    reasons.push(`layout_shift_flicker:index=${idx},t=${frames[idx].timestampMs}ms`);
  }

  return {
    ok: reasons.length === 0,
    frameCount: frames.length,
    emptyFlashFrames,
    layoutJumpFrames,
    maxConsecutiveDiff: Math.round(maxConsecutiveDiff * 10000) / 10000,
    reasons,
  };
}

export function analyzeVideoFileWithFfmpeg(videoPath, opts = {}) {
  const width = opts.width ?? 160;
  const height = opts.height ?? 90;
  const fps = opts.fps ?? 6;
  const raw = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      videoPath,
      '-vf',
      `fps=${fps},scale=${width}:${height},format=gray`,
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const frameSize = width * height;
  const count = Math.floor(raw.length / frameSize);
  const frames = [];
  for (let i = 0; i < count; i += 1) {
    frames.push({
      timestampMs: Math.round((i * 1000) / fps),
      width,
      height,
      pixels: new Uint8Array(raw.buffer, raw.byteOffset + i * frameSize, frameSize),
    });
  }
  return analyzeFrameSequence(frames, opts);
}

const isEntrypoint =
  process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (isEntrypoint) {
  const videoPath = process.argv[2];
  if (!videoPath) {
    console.error(
      'Usage: node scripts/gates/ui-flicker-detector.mjs <video-path> (see docs/ops/verification-3-layer.md)',
    );
    process.exit(2);
  }
  const report = analyzeVideoFileWithFfmpeg(videoPath);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}
