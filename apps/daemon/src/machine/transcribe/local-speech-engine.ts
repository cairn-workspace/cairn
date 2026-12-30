import { type ChildProcess, spawn } from 'node:child_process';
import { childEnv } from '../child-env.js';
import { createRollingTranscript } from './rolling-transcript.js';
import type { SpeechLibrary } from './speech-library.js';
import {
  SPEECH_WORKER_READY,
  type SpeechWorkerRequest,
  speechWorkerReplySchema,
} from './speech-worker.js';
import { type TranscribeEngine, TranscribeError } from './transcribe-service.js';

interface SpeechWorker {
  readonly ready: Promise<void>;
  decode(samples: Float32Array<ArrayBuffer>, vocabulary: readonly string[]): Promise<string>;
  stop(): void;
}

function startWorker(command: string, args: readonly string[]): SpeechWorker {
  const child: ChildProcess = spawn(command, [...args], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
    env: childEnv(),
    windowsHide: true,
  });
  const waiting = new Map<
    number,
    { resolve: (text: string) => void; reject: (error: Error) => void }
  >();
  let lastId = SPEECH_WORKER_READY;
  const ask = (id: number) =>
    new Promise<string>((resolve, reject) => waiting.set(id, { resolve, reject }));
  const fail = (message: string) => {
    for (const { reject } of waiting.values()) reject(new TranscribeError('failed', message));
    waiting.clear();
  };
  const ready = ask(SPEECH_WORKER_READY).then(() => {});
  child.on('message', (raw) => {
    const reply = speechWorkerReplySchema.parse(raw);
    const caller = waiting.get(reply.id);
    waiting.delete(reply.id);
    if (reply.error !== undefined) caller?.reject(new TranscribeError('failed', reply.error));
    else caller?.resolve(reply.text ?? '');
  });
  child.on('error', (error) => fail(error.message));
  child.on('exit', () => fail('The speech engine stopped'));
  return {
    ready,
    decode(samples, vocabulary) {
      if (!child.connected) {
        return Promise.reject(new TranscribeError('failed', 'The speech engine stopped'));
      }
      lastId += 1;
      const request: SpeechWorkerRequest = { id: lastId, samples, vocabulary: [...vocabulary] };
      const answer = ask(lastId);
      child.send(request);
      return answer;
    },
    stop() {
      child.kill();
    },
  };
}

export function createLocalSpeechEngine(options: {
  readonly library: SpeechLibrary;
  readonly command: string;
  readonly args: readonly string[];
}): TranscribeEngine {
  const { library } = options;
  let worker: SpeechWorker | null = null;
  return {
    name: 'transcribe-cpp',
    streaming: true,
    models: () => library.models(),
    isAvailable: (model) => library.pick(model) !== null,
    async load(wanted) {
      const model = library.pick(wanted);
      if (model === null)
        throw new TranscribeError('engine_unavailable', 'No speech model is ready');
      const started = startWorker(options.command, [
        ...options.args,
        library.engineDir(),
        library.modelPath(model),
      ]);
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
      const transcript = createRollingTranscript((samples) => active.decode(samples, input.hints));
      return {
        pushAudio: (pcm) => transcript.push(pcm),
        finish: (rest) => transcript.finish(rest),
        cancel: () => {},
      };
    },
  };
}
