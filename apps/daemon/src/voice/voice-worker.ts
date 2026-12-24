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

export function voiceConfig(dir: string): object {
  const at = (file: string) => join(dir, file);
  return {
    model: {
      matcha: {
        tokens: at('tokens.txt'),
        dataDir: at('espeak-ng-data'),
        acousticModel: at('model-steps-3.onnx'),
        vocoder: at(VOCODER_FILE),
        lexicon: at('lexicon.txt'),
      },
      numThreads: THREADS,
      provider: 'cpu',
    },
    ruleFsts: ['phone-zh.fst', 'date-zh.fst', 'number-zh.fst'].map(at).join(','),
    maxNumSentences: 1,
  };
}

export async function runVoiceWorker(engineDir: string, modelDir: string): Promise<void> {
  await serveEngine(requestSchema, async () => {
    const load = nodeCreateRequire(join(engineDir, 'index.js'));
    const engine: VoiceEngineModule = load('sherpa-onnx-node');
    const voice = new engine.OfflineTts(voiceConfig(modelDir));
    return async ({ text, speed }) => {
      const { samples, sampleRate } = voice.generate({
        text,
        sid: 0,
        speed,
        enableExternalBuffer: false,
      });
      return { samples, sampleRate };
    };
  });
}
