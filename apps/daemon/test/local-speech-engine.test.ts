import { afterEach, describe, expect, it } from 'vitest';
import { createLocalSpeechEngine } from '../src/machine/transcribe/local-speech-engine.js';
import type { SpeechLibrary } from '../src/machine/transcribe/speech-library.js';
import { SPEECH_WORKER_READY } from '../src/machine/transcribe/speech-worker.js';
import { TranscribeError } from '../src/machine/transcribe/transcribe-service.js';

function makeLibrary(availableModel: string | null = 'whisper-tiny'): SpeechLibrary {
  return {
    models: () => (availableModel ? [availableModel] : []),
    pick: (wanted?: string) => {
      if (availableModel === null) return null;
      return wanted === undefined || wanted === availableModel ? availableModel : null;
    },
    engineDir: () => '/tmp/fake-engine-dir',
    modelPath: (model: string) => `/tmp/fake-models/${model}.bin`,
  } as never as SpeechLibrary;
}

const activeEngines: Array<ReturnType<typeof createLocalSpeechEngine>> = [];

afterEach(async () => {
  while (activeEngines.length > 0) {
    await activeEngines.pop()?.unload();
  }
});

describe('local-speech-engine', () => {
  it('exposes metadata and rejects load/createSession when unavailable or unloaded', async () => {
    const emptyEngine = createLocalSpeechEngine({
      library: makeLibrary(null),
      command: process.execPath,
      args: ['-e', ''],
    });
    expect(emptyEngine.name).toBe('transcribe-cpp');
    expect(emptyEngine.streaming).toBe(true);
    expect(emptyEngine.models?.()).toEqual([]);
    expect(emptyEngine.isAvailable()).toBe(false);
    await expect(emptyEngine.load()).rejects.toThrow(TranscribeError);
    expect(() => emptyEngine.createSession({ hints: [], sampleRate: 16000, channels: 1 })).toThrow(
      'No speech model is loaded',
    );
  });

  it('loads an IPC worker, decodes PCM audio, and cleans up on unload', async () => {
    const workerScript = `
      const engineDir = process.argv[1];
      const modelPath = process.argv[2];
      process.send({ id: ${SPEECH_WORKER_READY} });
      process.on('message', (req) => {
        if (req.vocabulary && req.vocabulary.includes('fail-me')) {
          process.send({ id: req.id, error: 'decode boom' });
          return;
        }
        process.send({ id: req.id, text: 'heard:' + req.samples.length + ':' + engineDir + ':' + modelPath });
      });
    `;
    const engine = createLocalSpeechEngine({
      library: makeLibrary('whisper-tiny'),
      command: process.execPath,
      args: ['-e', workerScript],
    });
    activeEngines.push(engine);

    expect(engine.isAvailable('whisper-tiny')).toBe(true);
    await engine.load('whisper-tiny');

    const session = engine.createSession({ hints: ['cairn'], sampleRate: 16000, channels: 1 });
    const pcm = Buffer.alloc(32000);
    for (let i = 0; i < 16000; i += 1) pcm.writeInt16LE(1000, i * 2);
    const transcript = await session.finish(pcm);
    expect(transcript).toContain(
      'heard:16000:/tmp/fake-engine-dir:/tmp/fake-models/whisper-tiny.bin',
    );

    const errSession = engine.createSession({ hints: ['fail-me'], sampleRate: 16000, channels: 1 });
    await expect(errSession.finish(pcm)).rejects.toThrow('decode boom');

    await engine.unload();
    expect(() => engine.createSession({ hints: [], sampleRate: 16000, channels: 1 })).toThrow(
      'No speech model is loaded',
    );
  });

  it('rejects load when the speech worker exits before signaling ready', async () => {
    const engine = createLocalSpeechEngine({
      library: makeLibrary('whisper-tiny'),
      command: process.execPath,
      args: ['-e', 'process.exit(1)'],
    });
    activeEngines.push(engine);

    await expect(engine.load('whisper-tiny')).rejects.toThrow('The speech engine stopped');
  });
});
