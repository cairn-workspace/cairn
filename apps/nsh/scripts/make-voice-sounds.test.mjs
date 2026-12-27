import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildWoodenVoiceSounds } from './make-voice-sounds.mjs';

const SOUNDS_DIR = join(import.meta.dirname, '../assets/sounds');

function inspectWav(buf) {
  assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(buf.subarray(8, 16).toString('ascii'), 'WAVEfmt ');
  assert.equal(buf.readUInt16LE(22), 1);
  assert.equal(buf.readUInt32LE(24), 44_100);
  assert.equal(buf.readUInt16LE(34), 16);
  const dataBytes = buf.readUInt32LE(40);
  assert.equal(buf.length, 44 + dataBytes);
  const sampleCount = dataBytes / 2;
  let peak = 0;
  let tailPeak = 0;
  const tailStart = Math.floor(sampleCount * 0.85);
  for (let i = 0; i < sampleCount; i += 1) {
    const abs = Math.abs(buf.readInt16LE(44 + i * 2)) / 32_767;
    if (abs > peak) peak = abs;
    if (i >= tailStart && abs > tailPeak) tailPeak = abs;
  }
  return { seconds: sampleCount / 44_100, peak, tailPeak };
}

test('wooden voice sound assets match generator output and have dry percussive envelopes', () => {
  const generated = buildWoodenVoiceSounds();
  assert.deepEqual(Object.keys(generated).sort(), [
    'dictation-end',
    'dictation-start',
    'talk-end',
    'talk-start',
  ]);
  for (const [name, expectedBuf] of Object.entries(generated)) {
    const onDisk = readFileSync(join(SOUNDS_DIR, `${name}.wav`));
    assert.equal(Buffer.compare(onDisk, expectedBuf), 0, `${name}.wav out of sync with generator`);
    const stats = inspectWav(onDisk);
    assert.ok(stats.peak > 0.15 && stats.peak < 0.95, `${name} peak out of range: ${stats.peak}`);
    assert.ok(stats.tailPeak < stats.peak * 0.15, `${name} tail not dry: ${stats.tailPeak}`);
    if (name.startsWith('dictation-')) {
      assert.ok(stats.seconds >= 0.14 && stats.seconds <= 0.22, `${name} duration: ${stats.seconds}`);
    } else {
      assert.ok(stats.seconds >= 0.26 && stats.seconds <= 0.42, `${name} duration: ${stats.seconds}`);
    }
  }
});
