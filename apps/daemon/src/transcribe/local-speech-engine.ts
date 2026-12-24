import { type EngineWorker, startEngineWorker } from './engine-worker.js';
import { createRollingTranscript } from './rolling-transcript.js';
import type { SpeechLibrary } from './speech-library.js';
import { speechWorkerReplySchema } from './speech-worker.js';
import { type TranscribeEngine, TranscribeError } from './transcribe-service.js';

export function createLocalSpeechEngine(options: {
  readonly library: SpeechLibrary;
  readonly command: string;
  readonly args: readonly string[];
}): TranscribeEngine {
  const { library } = options;
  let worker: EngineWorker<{ id: number; text?: string | undefined }> | null = null;
  return {
    name: 'transcribe-cpp',
    streaming: true,
    models: () => library.models(),
    isAvailable: (model) => library.pick(model) !== null,
    async load(wanted) {
      const model = library.pick(wanted);
      if (model === null)
        throw new TranscribeError('engine_unavailable', 'No speech model is ready');
      const started = startEngineWorker({
        command: options.command,
        args: [...options.args, library.engineDir(), library.modelPath(model)],
        replySchema: speechWorkerReplySchema,
        errorOf: (message) => new TranscribeError('failed', message),
      });
      worker = started;
      await started.ready;
    },
    async unload() {
      worker?.stop();
      worker = null;
    },
    createSession(input) {
      const active = worker;
      if (active === null) {
        throw new TranscribeError('engine_unavailable', 'No speech model is loaded');
      }
      const transcript = createRollingTranscript(async (samples) => {
        const { text } = await active.ask({ samples, vocabulary: [...input.hints] });
        return text ?? '';
      });
      return {
        pushAudio: (pcm) => transcript.push(pcm),
        finish: (rest) => transcript.finish(rest),
        cancel: () => {},
      };
    },
  };
}
