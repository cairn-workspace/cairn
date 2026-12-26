import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const RATE = 44_100;
const OUT = join(import.meta.dirname, '../assets/sounds');
const PARTIALS = [
  [1, 1, 1],
  [2, 0.28, 0.6],
  [3, 0.1, 0.35],
];

function tone(samples, { at, hz, seconds, gain }) {
  const first = Math.round(at * RATE);
  for (let i = 0; first + i < samples.length; i += 1) {
    const t = i / RATE;
    const attack = Math.min(1, t / 0.006);
    for (const [multiple, level, life] of PARTIALS) {
      const decay = Math.exp((-t * 5) / (seconds * life));
      samples[first + i] += Math.sin(2 * Math.PI * hz * multiple * t) * attack * decay * level * gain;
    }
  }
}

function wav(seconds, notes) {
  const samples = new Float64Array(Math.round(seconds * RATE));
  for (const note of notes) tone(samples, note);
  const fade = Math.round(0.03 * RATE);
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

const D5 = 587.33;
const A5 = 880;
const G4 = 392;
const D6 = 1174.66;

const SOUNDS = {
  'dictation-start': wav(0.26, [
    { at: 0, hz: D5, seconds: 0.2, gain: 0.13 },
    { at: 0.07, hz: A5, seconds: 0.26, gain: 0.15 },
  ]),
  'dictation-end': wav(0.26, [
    { at: 0, hz: A5, seconds: 0.2, gain: 0.13 },
    { at: 0.07, hz: D5, seconds: 0.26, gain: 0.15 },
  ]),
  'talk-start': wav(0.75, [
    { at: 0, hz: G4, seconds: 0.55, gain: 0.12 },
    { at: 0.09, hz: D5, seconds: 0.6, gain: 0.12 },
    { at: 0.18, hz: A5, seconds: 0.7, gain: 0.12 },
    { at: 0.27, hz: D6, seconds: 0.75, gain: 0.07 },
  ]),
  'talk-end': wav(0.6, [
    { at: 0, hz: A5, seconds: 0.45, gain: 0.11 },
    { at: 0.09, hz: D5, seconds: 0.5, gain: 0.12 },
    { at: 0.18, hz: G4, seconds: 0.6, gain: 0.13 },
  ]),
};

mkdirSync(OUT, { recursive: true });
for (const [name, sound] of Object.entries(SOUNDS)) writeFileSync(join(OUT, `${name}.wav`), sound);
