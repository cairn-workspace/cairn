import type { OarMachineRunnerOptions } from '../../engine/machine-oar-runner/types.js';
import type { DesktopController } from '../../machine/desktop/desktop-stream-types.js';
import type { SpeechLibrary } from '../../machine/transcribe/speech-library.js';
import type { LocalTranscribeService } from '../../machine/transcribe/transcribe-service.js';
import { createDisabledDesktopController } from './disabled-desktop.js';
import { createRunnerCapabilityRegistry } from './toggles.js';

export interface LoadedRunnerOptionalCapabilities {
  readonly desktop: DesktopController;
  readonly speech: {
    readonly transcribeService: LocalTranscribeService;
    readonly speechLibrary: SpeechLibrary;
  } | null;
}

export async function loadOptionalRunnerCapabilities(
  options: OarMachineRunnerOptions,
  onStateChange: () => void,
): Promise<LoadedRunnerOptionalCapabilities> {
  const capabilities = createRunnerCapabilityRegistry({ home: options.paths.home });
  const desktop =
    options.desktop ??
    (await capabilities.loadIfEnabled('cua', async () => {
      const mod = await import('../../machine/desktop/desktop-stream.js');
      return mod.createDesktopController({
        cairnHome: options.paths.home,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        log: (line) => options.logger.machine(line),
        onStateChange,
      });
    })) ??
    createDisabledDesktopController();
  const speech = await capabilities.loadIfEnabled('voice', async () => {
    const mod = await import('../../engine/machine-oar-runner/transcribe.js');
    return mod.startRunnerTranscribe(options, onStateChange);
  });
  return { desktop, speech };
}
