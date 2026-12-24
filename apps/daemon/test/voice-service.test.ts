import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createModelLibrary } from '../src/transcribe/speech-library.js';
import { VOICE_MODELS, voiceEnginePackages } from '../src/voice/voice-models.js';
import { createLocalVoiceService, type VoiceLibrary, wavOf } from '../src/voice/voice-service.js';

const WORKER = `
process.on('message', ({ id, text, sid }) => {
  if (text === 'crash' || text.includes('——')) process.exit(1);
  const samples = text === 'silent' ? new Float32Array() : new Float32Array([0, 1, -2, sid / 100]);
  process.send({ id, samples, sampleRate: 16000 });
});
process.send({ id: 0 });
`;

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

describe('voices kept on this computer', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'voices-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const archived = (vocoderDigest?: string) => {
    mkdirSync(join(root, 'made', 'tiny'), { recursive: true });
    writeFileSync(join(root, 'made', 'tiny', 'model.onnx'), 'weights');
    execFileSync('tar', ['-cjf', join(root, 'tiny.tar.bz2'), '-C', join(root, 'made'), 'tiny']);
    const archive = readFileSync(join(root, 'tiny.tar.bz2'));
    const vocoder = Buffer.from('vocoder');
    const pinned = (url: string, digest: string) => ({
      url,
      hash: { algorithm: 'sha256', digest } as const,
    });
    const model = {
      id: 'tiny',
      sizeBytes: archive.byteLength + vocoder.byteLength,
      file: 'tiny',
      download: pinned('https://voices.test/archive', sha256(archive)),
      unpackWith: [
        {
          file: 'vocoder.onnx',
          download: pinned('https://voices.test/vocoder', vocoderDigest ?? sha256(vocoder)),
        },
      ],
    };
    const library = createModelLibrary({
      root: join(root, 'home'),
      catalog: [model],
      factsOf: ({ id }) => ({ id }),
      engineVersion: '1',
      packages: [],
      fetchImpl: async (url) =>
        new Response(new Uint8Array(String(url).endsWith('archive') ? archive : vocoder)),
    });
    return { library, dir: library.modelPath(model) };
  };

  it('an archive is ready only when every part of it is in place, and goes away whole', async () => {
    const { library, dir } = archived();
    await library.install('tiny');
    expect(library.models()).toEqual([{ id: 'tiny', state: 'ready' }]);
    expect(readFileSync(join(dir, 'model.onnx'), 'utf8')).toBe('weights');
    expect(readFileSync(join(dir, 'vocoder.onnx'), 'utf8')).toBe('vocoder');
    library.remove('tiny');
    expect(existsSync(dir)).toBe(false);
  });

  it('a part with the wrong checksum leaves nothing behind', async () => {
    const { library, dir } = archived('0'.repeat(64));
    await library.install('tiny');
    expect(library.models()).toEqual([{ id: 'tiny', state: 'failed' }]);
    for (const left of ['', '.partial', '.unpacked']) expect(existsSync(dir + left)).toBe(false);
  });

  const service = (downloaded = true) => {
    const script = join(root, 'worker.cjs');
    writeFileSync(script, WORKER);
    const library: Pick<VoiceLibrary, 'pick' | 'models' | 'engineDir' | 'modelPath'> = {
      pick: (id) => (downloaded ? (VOICE_MODELS.find((model) => model.id === id) ?? null) : null),
      models: () => [],
      engineDir: () => root,
      modelPath: () => root,
    };
    return createLocalVoiceService({
      library: library as VoiceLibrary,
      command: process.execPath,
      args: [script],
    });
  };

  it('reads in the asked voice, in the first one when it is unknown, and recovers from a crash', async () => {
    const voice = service();
    const last = async (asked?: string) => {
      const said = await voice.speak({
        modelId: 'kokoro-zh-en',
        text: '好',
        ...(asked ? { voice: asked } : {}),
      });
      if (said.status !== 'spoken') throw new Error(said.error);
      return Buffer.from(said.audioBase64, 'base64').readInt16LE(50);
    };
    expect(await last('58')).toBe(Math.round(0.58 * 32_767));
    expect(await last('Kore')).toBe(Math.round(0.03 * 32_767));
    expect(await voice.speak({ modelId: 'kokoro-zh-en', text: 'crash' })).toMatchObject({
      status: 'failed',
    });
    expect(await last('58')).toBe(Math.round(0.58 * 32_767));
    expect(await voice.speak({ modelId: 'kokoro-zh-en', text: 'silent' })).toMatchObject({
      status: 'failed',
    });
    voice.dispose();
  });

  it('text with nothing to pronounce is a short pause and never reaches the engine', async () => {
    const voice = service();
    const said = await voice.speak({ modelId: 'matcha-zh-en', text: '——🎉' });
    expect(said.status).toBe('spoken');
    voice.dispose();
  });

  it('a voice that is not downloaded says so', async () => {
    expect(await service(false).speak({ modelId: 'matcha-zh-en', text: '好' })).toEqual({
      status: 'failed',
      error: 'This voice is not downloaded',
    });
  });

  it('loud samples are clipped, not wrapped', () => {
    const wav = wavOf(new Float32Array([2, -2]), 16_000);
    expect([wav.readInt16LE(44), wav.readInt16LE(46)]).toEqual([32_767, -32_767]);
    expect(wav.readUInt32LE(24)).toBe(16_000);
  });

  it('every download is pinned and every supported platform has an engine', () => {
    for (const { download, unpackWith } of VOICE_MODELS) {
      for (const part of [download, ...(unpackWith ?? []).map((one) => one.download)]) {
        expect(part.hash.digest).toMatch(/^[0-9a-f]{64}$/);
      }
    }
    for (const at of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64']) {
      const [platform, arch] = at.split('-');
      expect(voiceEnginePackages(platform, arch)).toHaveLength(2);
    }
    expect(voiceEnginePackages('freebsd', 'x64')).toBeNull();
  });
});
