import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSpeechLibrary } from '../src/machine/transcribe/speech-library.js';
import {
  SPEECH_MODELS,
  type SpeechModel,
  speechEnginePackages,
} from '../src/machine/transcribe/speech-models.js';

const weights = Buffer.from('speech model weights');
const model: SpeechModel = {
  id: 'tiny',
  label: 'Tiny',
  sizeBytes: weights.byteLength,
  languages: 2,
  vocabulary: true,
  file: 'tiny.gguf',
  download: {
    url: 'https://models.test/tiny.gguf',
    hash: { algorithm: 'sha256', digest: createHash('sha256').update(weights).digest('hex') },
  },
};

describe('speech model library', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'speech-library-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const open = (body: () => Response, states: string[] = []) => {
    const library = createSpeechLibrary({
      root,
      catalog: [model],
      packages: [],
      fetchImpl: async () => body(),
      onChange: () => states.push(library.models()[0]?.state ?? ''),
    });
    return library;
  };

  it('downloads a model, reports it ready, and removes it again', async () => {
    const states: string[] = [];
    const library = open(() => new Response(weights), states);
    expect(library.pick()).toBeNull();
    await library.install('tiny');
    expect(states.at(0)).toBe('downloading');
    expect(states.at(-1)).toBe('ready');
    expect(library.pick('tiny')?.id).toBe('tiny');
    expect(readFileSync(library.modelPath(model))).toEqual(weights);
    library.remove('tiny');
    expect(library.models()[0]?.state).toBe('absent');
    expect(existsSync(library.modelPath(model))).toBe(false);
  });

  it('keeps nothing whose checksum is wrong', async () => {
    const library = open(() => new Response(Buffer.from('other model weights!')));
    await library.install('tiny');
    expect(library.models()[0]?.state).toBe('failed');
    expect(existsSync(library.modelPath(model))).toBe(false);
    expect(existsSync(`${library.modelPath(model)}.partial`)).toBe(false);
  });

  it('a removed download stops and is not a failure', async () => {
    const library = open(() => new Response(new ReadableStream({ start() {} })));
    const installing = library.install('tiny');
    await expect.poll(() => library.models()[0]?.state).toBe('downloading');
    library.remove('tiny');
    await installing;
    expect(library.models()[0]?.state).toBe('absent');
  });

  it('every download is pinned and every supported platform has an engine', () => {
    for (const entry of SPEECH_MODELS) {
      expect(entry.download.url).toMatch(/\/resolve\/[0-9a-f]{40}\//);
      expect(entry.download.hash.digest).toMatch(/^[0-9a-f]{64}$/);
    }
    for (const [platform, arch] of [
      ['darwin', 'arm64'],
      ['darwin', 'x64'],
      ['linux', 'x64'],
      ['linux', 'arm64'],
      ['win32', 'x64'],
    ] as const) {
      expect(speechEnginePackages(platform, arch)).toHaveLength(4);
    }
    expect(speechEnginePackages('freebsd', 'x64')).toBeNull();
  });
});
