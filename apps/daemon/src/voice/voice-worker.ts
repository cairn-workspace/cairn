import { createRequire as nodeCreateRequire } from 'node:module';
import { join } from 'node:path';
import { z } from 'zod';
import { serveEngine } from '../transcribe/engine-worker.js';
import { VOCODER_FILE } from './voice-models.js';

export const VOICE_WORKER_COMMAND = 'voice-worker';
const THREADS = 4;

const requestSchema = z.object({
  id: z.number().int(),
  text: z.string(),
  sid: z.number().int().nonnegative(),
  speed: z.number(),
});

export const voiceWorkerReplySchema = z.object({
  id: z.number().int(),
  samples: z.instanceof(Float32Array).optional(),
  sampleRate: z.number().int().positive().optional(),
  error: z.string().optional(),
});
export type VoiceWorkerReply = z.infer<typeof voiceWorkerReplySchema>;

interface VoiceEngineModule {
  readonly OfflineTts: new (
    config: object,
  ) => {
    generate(request: { text: string; sid: number; speed: number; enableExternalBuffer: false }): {
      samples: Float32Array;
      sampleRate: number;
    };
  };
}

export function voiceConfig(kind: string, dir: string): object {
  const at = (file: string) => join(dir, file);
  const parts = { tokens: at('tokens.txt'), dataDir: at('espeak-ng-data') };
  const model =
    kind === 'matcha'
      ? {
          matcha: {
            ...parts,
            acousticModel: at('model-steps-3.onnx'),
            vocoder: at(VOCODER_FILE),
            lexicon: at('lexicon.txt'),
          },
        }
      : {
          kokoro: {
            ...parts,
            model: at('model.onnx'),
            voices: at('voices.bin'),
            dictDir: at('dict'),
            lexicon: [at('lexicon-us-en.txt'), at('lexicon-zh.txt')].join(','),
          },
        };
  return {
    model: { ...model, numThreads: THREADS, provider: 'cpu' },
    ruleFsts: ['phone-zh.fst', 'date-zh.fst', 'number-zh.fst'].map(at).join(','),
    maxNumSentences: 1,
  };
}

export async function runVoiceWorker(
  engineDir: string,
  kind: string,
  modelDir: string,
): Promise<void> {
  await serveEngine(requestSchema, async () => {
    const load = nodeCreateRequire(join(engineDir, 'index.js'));
    const engine: VoiceEngineModule = load('sherpa-onnx-node');
    const voice = new engine.OfflineTts(voiceConfig(kind, modelDir));
    return async ({ text, sid, speed }) => {
      const { samples, sampleRate } = voice.generate({
        text,
        sid,
        speed,
        enableExternalBuffer: false,
      });
      return { samples, sampleRate };
    };
  });
}
