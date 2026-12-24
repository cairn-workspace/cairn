import { join } from 'node:path';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import { nodeCliArgv } from '../cli-worker-tools.js';
import {
  createLocalVoiceService,
  createVoiceLibrary,
  type LocalVoiceService,
  type VoiceLibrary,
} from '../voice/voice-service.js';
import { VOICE_WORKER_COMMAND } from '../voice/voice-worker.js';
import type { OarMachineRunnerOptions } from './types.js';

export function startRunnerVoice(
  options: Pick<OarMachineRunnerOptions, 'paths' | 'logger' | 'signal'>,
  onChange: () => void,
): { readonly voiceService: LocalVoiceService; readonly voiceLibrary: VoiceLibrary } {
  const voiceLibrary = createVoiceLibrary({
    root: join(options.paths.home, 'voices'),
    log: (line) => options.logger.machine(line),
    onChange,
  });
  const voiceService = createLocalVoiceService({
    library: voiceLibrary,
    command: nodeExecPath(),
    args: nodeCliArgv(process.argv[1] ?? '', [VOICE_WORKER_COMMAND]),
  });
  options.signal.addEventListener('abort', () => voiceService.dispose(), { once: true });
  return { voiceService, voiceLibrary };
}
