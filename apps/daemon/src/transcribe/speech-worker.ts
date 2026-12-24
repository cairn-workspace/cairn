import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

export const SPEECH_WORKER_COMMAND = 'speech-worker';

const requestSchema = z.object({
  id: z.number().int(),
  samples: z.instanceof(Float32Array),
  vocabulary: z.array(z.string()),
});
export type SpeechWorkerRequest = z.infer<typeof requestSchema>;

export const speechWorkerReplySchema = z.object({
  id: z.number().int(),
  text: z.string().optional(),
  error: z.string().optional(),
});
export type SpeechWorkerReply = z.infer<typeof speechWorkerReplySchema>;

export const SPEECH_WORKER_READY = 0;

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
  const reply = (message: SpeechWorkerReply) => process.send?.(message);
  process.once('disconnect', () => process.exit(0));
  try {
    const entry = join(engineDir, 'node_modules', 'transcribe-cpp', 'dist', 'index.js');
    const engine: SpeechEngineModule = await import(pathToFileURL(entry).href);
    const model = await engine.TranscribeModel.load(modelPath);
    await model.transcribe(new Float32Array(8_000), { timestamps: 'none' });
    const takesWords = model.supports('vocabulary');
    let queue = Promise.resolve();
    process.on('message', (raw) => {
      const request = requestSchema.parse(raw);
      queue = queue.then(async () => {
        try {
          const { text } = await model.transcribe(request.samples, {
            timestamps: 'none',
            ...(takesWords && request.vocabulary.length > 0
              ? { vocabulary: request.vocabulary }
              : {}),
          });
          reply({ id: request.id, text });
        } catch (error) {
          reply({ id: request.id, error: error instanceof Error ? error.message : String(error) });
        }
      });
    });
    reply({ id: SPEECH_WORKER_READY });
  } catch (error) {
    reply({
      id: SPEECH_WORKER_READY,
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
    process.disconnect?.();
  }
}
