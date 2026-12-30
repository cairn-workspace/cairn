import { join } from 'node:path';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import { createLocalSpeechEngine } from '../../machine/transcribe/local-speech-engine.js';
import {
  createSpeechLibrary,
  type SpeechLibrary,
} from '../../machine/transcribe/speech-library.js';
import { SPEECH_WORKER_COMMAND } from '../../machine/transcribe/speech-worker.js';
import {
  createLocalTranscribeService,
  type LocalTranscribeService,
} from '../../machine/transcribe/transcribe-service.js';
import { nodeCliArgv } from '../cli-worker-tools.js';
import type { OarMachineRunnerOptions } from './types.js';

export function startRunnerTranscribe(
  options: Pick<
    OarMachineRunnerOptions,
    'paths' | 'transcribeEngine' | 'transcribeIdleUnloadMs' | 'logger' | 'signal'
  >,
  onChange: () => void,
): { readonly transcribeService: LocalTranscribeService; readonly speechLibrary: SpeechLibrary } {
  const log = (line: string) => options.logger.machine(line);
  const library = createSpeechLibrary({ root: join(options.paths.home, 'speech'), log, onChange });
  const service = createLocalTranscribeService({
    engine:
      options.transcribeEngine ??
      createLocalSpeechEngine({
        library,
        command: nodeExecPath(),
        args: nodeCliArgv(process.argv[1] ?? '', [SPEECH_WORKER_COMMAND]),
      }),
    ...(options.transcribeIdleUnloadMs !== undefined
      ? { idleUnloadMs: options.transcribeIdleUnloadMs }
      : {}),
    log,
  });
  options.signal.addEventListener('abort', () => void service.dispose(), { once: true });
  return { transcribeService: service, speechLibrary: library };
}
