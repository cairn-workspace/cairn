import { TRANSCRIBE_SAMPLE_RATE } from '@cairn/shared';

const SECOND = TRANSCRIBE_SAMPLE_RATE;
const DECODE_EVERY = Math.round(SECOND * 0.7);
const SPAN_LIMIT = 10 * SECOND;
const CUT_SEARCH = 5 * SECOND;
const WINDOW = Math.round(SECOND * 0.2);
const SILENCE_RMS = 0.0025;
const WORD = /[\p{Script=Latin}\p{Nd}]/u;
const LATIN_END = /[\p{Script=Latin}\p{Nd}.,!?;:]/u;

export type DecodeSpeech = (samples: Float32Array<ArrayBuffer>) => Promise<string>;

function rms(samples: Float32Array, from: number, to: number): number {
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += (samples[i] ?? 0) ** 2;
  return Math.sqrt(sum / Math.max(1, to - from));
}

function hasSpeech(samples: Float32Array): boolean {
  for (let at = 0; at < samples.length; at += WINDOW) {
    if (rms(samples, at, Math.min(at + WINDOW, samples.length)) > SILENCE_RMS) return true;
  }
  return false;
}

export function quietestCut(samples: Float32Array): number {
  const first = Math.max(WINDOW, samples.length - CUT_SEARCH);
  let best = first;
  let quietest = Number.POSITIVE_INFINITY;
  for (let at = first; at + WINDOW <= samples.length; at += WINDOW / 2) {
    const loudness = rms(samples, at, at + WINDOW);
    if (loudness < quietest) {
      quietest = loudness;
      best = at + WINDOW / 2;
    }
  }
  return best;
}

export function joinSpeech(head: string, tail: string): string {
  if (head === '' || tail === '') return head + tail;
  const last = head.at(-1) ?? '';
  const latin = LATIN_END.test(last) && WORD.test(tail[0] ?? '');
  return latin ? `${head} ${tail}` : head + tail;
}

function pcmToSamples(pcm: Buffer): Float32Array<ArrayBuffer> {
  const samples = new Float32Array(pcm.byteLength / 2);
  for (let i = 0; i < samples.length; i += 1) samples[i] = pcm.readInt16LE(i * 2) / 32_768;
  return samples;
}

function append(head: Float32Array, tail: Float32Array): Float32Array<ArrayBuffer> {
  const joined = new Float32Array(head.length + tail.length);
  joined.set(head);
  joined.set(tail, head.length);
  return joined;
}

export function createRollingTranscript(decode: DecodeSpeech) {
  let span: Float32Array<ArrayBuffer> = new Float32Array(0);
  let undecoded = 0;
  let settled = '';

  const read = async (samples: Float32Array<ArrayBuffer>) =>
    hasSpeech(samples) ? (await decode(samples)).trim() : '';

  return {
    async push(pcm: Buffer): Promise<{ stable: string; tentative: string } | null> {
      const fresh = pcmToSamples(pcm);
      span = append(span, fresh);
      undecoded += fresh.length;
      if (undecoded < DECODE_EVERY) return null;
      undecoded = 0;
      if (span.length >= SPAN_LIMIT) {
        const cut = quietestCut(span);
        settled = joinSpeech(settled, await read(span.slice(0, cut)));
        span = span.slice(cut);
      }
      const text = joinSpeech(settled, await read(span));
      return { stable: settled, tentative: text.slice(settled.length) };
    },
    async finish(rest: Buffer): Promise<string> {
      span = append(span, pcmToSamples(rest));
      return joinSpeech(settled, await read(span));
    },
  };
}
