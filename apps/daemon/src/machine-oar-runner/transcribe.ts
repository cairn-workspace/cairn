import {
  createLocalTranscribeService,
  type LocalTranscribeService,
} from '../transcribe/transcribe-service.js';
import type { OarMachineRunnerOptions } from './types.js';

export function startRunnerTranscribe(
  options: Pick<
    OarMachineRunnerOptions,
    'transcribeEngine' | 'transcribeIdleUnloadMs' | 'logger' | 'signal'
  >,
): LocalTranscribeService {
  const service = createLocalTranscribeService({
    ...(options.transcribeEngine !== undefined ? { engine: options.transcribeEngine } : {}),
    ...(options.transcribeIdleUnloadMs !== undefined
      ? { idleUnloadMs: options.transcribeIdleUnloadMs }
      : {}),
    log: (line) => options.logger.machine(line),
  });
  options.signal.addEventListener('abort', () => void service.dispose(), { once: true });
  return service;
}
