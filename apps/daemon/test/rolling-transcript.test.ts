import { describe, expect, it } from 'vitest';
import {
  createRollingTranscript,
  joinSpeech,
  quietestCut,
} from '../src/machine/transcribe/rolling-transcript.js';

const RATE = 16_000;
const pcm = (seconds: number, level: number) => {
  const bytes = Buffer.alloc(Math.round(seconds * RATE) * 2);
  for (let i = 0; i < bytes.length / 2; i += 1) bytes.writeInt16LE(i % 2 ? level : -level, i * 2);
  return bytes;
};

describe('rolling transcript', () => {
  it('settles the text before a pause and only decodes the rest again', async () => {
    const lengths: number[] = [];
    const transcript = createRollingTranscript(async (samples) => {
      lengths.push(samples.length / RATE);
      return `段${lengths.length}`;
    });
    for (let second = 0; second < 8; second += 1) await transcript.push(pcm(1, 6_000));
    await transcript.push(pcm(1, 0));
    const cut = await transcript.push(pcm(1, 6_000));
    expect(cut?.stable).not.toBe('');
    expect(Math.max(...lengths)).toBeLessThanOrEqual(10);
    const last = await transcript.finish(Buffer.alloc(0));
    expect(last.startsWith(cut?.stable ?? '-')).toBe(true);
    expect(lengths.at(-1)).toBeLessThan(3);
  });

  it('never asks the model about silence', async () => {
    let asked = 0;
    const transcript = createRollingTranscript(async () => {
      asked += 1;
      return '谢谢观看';
    });
    await transcript.push(pcm(3, 0));
    expect(await transcript.finish(Buffer.alloc(0))).toBe('');
    expect(asked).toBe(0);
  });

  it('cuts in the pause and spaces only Latin words', () => {
    const samples = new Float32Array(10 * RATE).fill(0.2);
    samples.fill(0, 7 * RATE, 8 * RATE);
    const cut = quietestCut(samples) / RATE;
    expect(cut).toBeGreaterThanOrEqual(7);
    expect(cut).toBeLessThanOrEqual(8);
    expect(joinSpeech('Run it.', 'Then stop')).toBe('Run it. Then stop');
    expect(joinSpeech('先跑测试。', '再合并')).toBe('先跑测试。再合并');
    expect(joinSpeech('café', 'über')).toBe('café über');
  });
});
