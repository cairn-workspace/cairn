import type { MachineGoodbyeReason } from '@cairn/shared';
import type { MachineClient } from '../../machine/client.js';
import type { DesktopController } from '../../machine/desktop/desktop-stream.js';
import type { MobileBridge } from '../../machine/mobile/mobile-bridge.js';
import type { PtySessionManager } from '../../machine/pty/pty-session-manager.js';
import type { ScriptWatches } from '../../machine/script-watches.js';
import type { TaskApps } from '../../machine/task-apps.js';
import type { MachineToolService } from '../../machine/tools/service.js';
import type { WorkspacePortAllocator } from '../../workspace/port-allocator.js';
import type { OarWorkerMachineStreamHandle } from '../oar/worker-stream.js';
import type { PresenceController } from './presence.js';
import type { OarMachineRunnerHandle, OarRunnerSelfUpdateWiring } from './types.js';

const OFFLINE_REPORT_TIMEOUT_MS = 2_000;

export function createRunnerLifecycle(options: {
  readonly machineId: string;
  readonly client: MachineClient;
  readonly stopAuthenticated: () => void;
  readonly stream: OarWorkerMachineStreamHandle;
  readonly presence: PresenceController;
  readonly provisionAbort: AbortController;
  readonly unwatchAccounts: () => void;
  readonly portAllocator: WorkspacePortAllocator;
  readonly keepAwakeStop: () => void;
  readonly ptySessions: PtySessionManager;
  readonly taskApps: TaskApps;
  readonly scriptWatches?: ScriptWatches;
  readonly desktop: DesktopController;
  readonly mobileBridge?: MobileBridge;
  readonly machineTools: MachineToolService;
  readonly selfUpdate?: OarRunnerSelfUpdateWiring;
  readonly isRelaysIdle: () => boolean;
  readonly onDisposeStart: () => void;
  readonly stopMemoryHold?: () => void;
}): OarMachineRunnerHandle {
  let selfUpdateExitCode: number | null = null;
  if (options.selfUpdate !== undefined) {
    options.selfUpdate.wireControls({
      isIdle: () => options.stream.dispatcher.inFlightCount === 0 && options.isRelaysIdle(),
      activeTaskCount: () => options.stream.dispatcher.inFlightCount,
      pauseClaims: () => options.stream.dispatcher.holdNewWork(),
      resumeClaims: () => options.stream.dispatcher.releaseHeldWork(),
      exitForSwap: (code) => {
        selfUpdateExitCode = code;
        void options.stream.dispose();
      },
      onStateChange: () => {
        options.presence.triggerPresenceIfConnected();
      },
    });
  }

  let accessStopped = false;
  const stopAccess = () => {
    options.provisionAbort.abort();
    options.presence.stopPresenceTimer();
    if (accessStopped) return;
    accessStopped = true;
    options.stopAuthenticated();
  };
  const done = options.stream.done.finally(stopAccess);
  let disposing: Promise<void> | undefined;

  return {
    machineId: options.machineId,
    stream: options.stream,
    done,
    get selfUpdateExitCode() {
      return selfUpdateExitCode;
    },
    dispose(
      reason: MachineGoodbyeReason = 'closed',
      disposeOptions?: { readonly force?: boolean },
    ) {
      if (disposeOptions?.force === true && disposing !== undefined) {
        void options.stream.dispose({ force: true });
      }
      disposing ??= (async () => {
        options.onDisposeStart();
        options.stopMemoryHold?.();
        options.provisionAbort.abort();
        const connectionId = options.presence.clearActiveConnectionId();
        options.presence.stopPresenceTimer();
        options.unwatchAccounts();
        if (selfUpdateExitCode === null) options.selfUpdate?.updater.stop();
        if (connectionId !== undefined) {
          await options.client
            .offline({ connectionId, reason }, AbortSignal.timeout(OFFLINE_REPORT_TIMEOUT_MS))
            .catch(() => {});
        }
        await options.stream.dispose(disposeOptions);
        await options.taskApps.dispose();
        await options.scriptWatches?.dispose();
        options.portAllocator.releaseAll();
        options.keepAwakeStop();
        if (selfUpdateExitCode !== null && options.selfUpdate?.updater.shouldKeepTerminals()) {
          await options.ptySessions.detachAll().catch(() => {});
        } else {
          await options.ptySessions.disposeAll().catch(() => {});
        }
        await options.presence.closeLanDirect();
        await options.desktop.close().catch(() => {});
        await options.mobileBridge?.close().catch(() => {});
        await options.machineTools.close?.().catch(() => {});
        stopAccess();
      })();
      return disposing;
    },
  };
}
