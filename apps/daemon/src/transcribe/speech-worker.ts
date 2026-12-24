import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { serveEngine } from './engine-worker.js';

export const SPEECH_WORKER_COMMAND = 'speech-worker';

const requestSchema = z.object({
  id: z.number().int(),
  samples: z.instanceof(Float32Array),
  vocabulary: z.array(z.string()),
});
export const speechWorkerReplySchema = z.object({
  id: z.number().int(),
  text: z.string().optional(),
  error: z.string().optional(),
});
interface SpeechEngineModule {
  readonly TranscribeModel: {
    load(path: string): Promise<{
      supports(feature: 'vocabulary'): boolean;
      transcribe(
        samples: Float32Array,
        options: { timestamps: 'none'; vocabulary?: readonly string[] },
      ): Promise<{ text: string }>;
    }>;
  };
}

export async function runSpeechWorker(engineDir: string, modelPath: string): Promise<void> {
  await serveEngine(requestSchema, async () => {
    const entry = join(engineDir, 'node_modules', 'transcribe-cpp', 'dist', 'index.js');
    const engine: SpeechEngineModule = await import(pathToFileURL(entry).href);
    const model = await engine.TranscribeModel.load(modelPath);
    await model.transcribe(new Float32Array(8_000), { timestamps: 'none' });
    const takesWords = model.supports('vocabulary');
    return async ({ samples, vocabulary }) => {
      const { text } = await model.transcribe(samples, {
        timestamps: 'none',
        ...(takesWords && vocabulary.length > 0 ? { vocabulary } : {}),
      });
      return { text };
    };
  });
}
