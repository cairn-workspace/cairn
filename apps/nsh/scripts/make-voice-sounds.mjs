import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RATE = 44_100;
const OUT = join(import.meta.dirname, '../assets/sounds');
const WOOD_PARTIALS = [
  [1, 1, 1],
  [2.02, 0.14, 0.42],
  [3.93, 0.24, 0.22],
];

function woodenTap(samples, { at, hz, seconds, gain }) {
  const first = Math.round(at * RATE);
  for (let i = 0; first + i < samples.length; i += 1) {
    const t = i / RATE;
    const attack = Math.min(1, t / 0.002);
    const mallet = Math.sin(2 * Math.PI * hz * 1.5 * t) * Math.exp(-t / 0.0028) * 0.22 * gain;
    let body = 0;
    for (const [multiple, level, life] of WOOD_PARTIALS) {
      const decay = Math.exp((-t * 6.5) / (seconds * life));
      body += Math.sin(2 * Math.PI * hz * multiple * t) * attack * decay * level * gain;
    }
    samples[first + i] += body + mallet;
  }
}

function encodeWav(seconds, taps) {
  const samples = new Float64Array(Math.round(seconds * RATE));
  for (const tap of taps) woodenTap(samples, tap);
  const fade = Math.round(0.02 * RATE);
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((value, i) => {
    const end = Math.min(1, (samples.length - 1 - i) / fade);
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, value * end)) * 32_767), i * 2);
  });
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const D4 = 293.66;
const G4 = 392;
const D5 = 587.33;

export function buildWoodenVoiceSounds() {
  return {
    'dictation-start': encodeWav(0.2, [
      { at: 0, hz: G4, seconds: 0.11, gain: 0.24 },
      { at: 0.055, hz: D5, seconds: 0.13, gain: 0.27 },
    ]),
    'dictation-end': encodeWav(0.2, [
      { at: 0, hz: D5, seconds: 0.11, gain: 0.24 },
      { at: 0.055, hz: G4, seconds: 0.13, gain: 0.27 },
    ]),
    'talk-start': encodeWav(0.38, [
      { at: 0, hz: D4, seconds: 0.18, gain: 0.22 },
      { at: 0.075, hz: G4, seconds: 0.2, gain: 0.24 },
      { at: 0.15, hz: D5, seconds: 0.22, gain: 0.26 },
    ]),
    'talk-end': encodeWav(0.34, [
      { at: 0, hz: D5, seconds: 0.16, gain: 0.22 },
      { at: 0.07, hz: G4, seconds: 0.18, gain: 0.24 },
      { at: 0.14, hz: D4, seconds: 0.2, gain: 0.26 },
    ]),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  mkdirSync(OUT, { recursive: true });
  for (const [name, sound] of Object.entries(buildWoodenVoiceSounds())) {
    writeFileSync(join(OUT, `${name}.wav`), sound);
  }
}
