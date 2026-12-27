import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const RATE = 44_100;
const OUT = join(import.meta.dirname, '../assets/sounds');
const PARTIALS = [
  [1, 1, 0.45],
  [3.9, 0.35, 0.12],
  [9.2, 0.12, 0.05],
];

function tone(samples, { at, hz, seconds, gain }) {
  const first = Math.round(at * RATE);
  for (let i = 0; first + i < samples.length; i += 1) {
    const t = i / RATE;
    const attack = Math.min(1, t / 0.002);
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

const G4 = 392;
const C5 = 523.25;
const E5 = 659.25;
const G5 = 783.99;
const A5 = 880;

const DICTATION = [
  { at: 0, hz: E5, seconds: 0.2, gain: 0.28 },
  { at: 0.065, hz: A5, seconds: 0.22, gain: 0.26 },
];
const TALK = [
  { at: 0, hz: G4, seconds: 0.4, gain: 0.26 },
  { at: 0.09, hz: C5, seconds: 0.4, gain: 0.26 },
  { at: 0.18, hz: E5, seconds: 0.4, gain: 0.24 },
  { at: 0.27, hz: G5, seconds: 0.45, gain: 0.22 },
];

function falling(notes) {
  return notes.map((note, i) => ({ ...note, hz: notes[notes.length - 1 - i].hz }));
}

const SOUNDS = {
  'dictation-start': wav(0.22, DICTATION),
  'dictation-end': wav(0.22, falling(DICTATION)),
  'talk-start': wav(0.6, TALK),
  'talk-end': wav(0.6, falling(TALK)),
};

mkdirSync(OUT, { recursive: true });
for (const [name, sound] of Object.entries(SOUNDS)) writeFileSync(join(OUT, `${name}.wav`), sound);
