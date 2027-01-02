import type {
  ComputerCall,
  ComputerScreenRequest,
  MachineStreamEvent,
  MachineToolCallEvent,
} from '@cairn/shared';
import { computerCallSchema } from '@cairn/shared';
import type { OarWorkerSessionDispatcher } from './worker-stream-dispatcher.js';

/**
 * Normalize a legacy `{ type: 'computer' }` machine frame before it reaches the OAR runner's
 * computer receiver. Unknown fields are stripped and malformed calls are reported instead of
 * being silently dropped, so a bad frame cannot leave the server waiting for frames forever.
 */
export function normalizeOarComputerCall(call: ComputerCall): ComputerCall | null {
  const parsed = computerCallSchema.safeParse(call);
  return parsed.success ? parsed.data : null;
}

export type MachineAccountSyncStreamEvent = Extract<
  MachineStreamEvent,
  { type: `machine.account.sync.${string}` }
>;

export interface OarWorkerComputerReceiver {
  dispatch(call: ComputerCall): Promise<void> | void;
}

export interface OarWorkerStreamCallbackOptions {
  readonly onHello?: (connectionId: string) => void;
  readonly onComputerScreen?: (channel: ComputerScreenRequest) => void | Promise<void>;
  readonly onComputerClipboard?: (
    event: Extract<MachineStreamEvent, { type: 'computer.clipboard' }>,
  ) => void | Promise<void>;
  readonly onBrowserAction?: (
    event: Extract<MachineStreamEvent, { type: 'browser.action' }>,
  ) => void | Promise<void>;
  readonly onBrowserEnsure?: (
    event: Extract<MachineStreamEvent, { type: 'browser.ensure' }>,
  ) => void | Promise<void>;
  readonly onBrowserFileChooserRespond?: (
    event: Extract<MachineStreamEvent, { type: 'browser.filechooser.respond' }>,
  ) => void | Promise<void>;
  readonly onMachineTool?: (event: MachineToolCallEvent) => void | Promise<void>;
  readonly onWorkspaceFileRead?: (
    event: Extract<MachineStreamEvent, { type: 'workspace.file.read' }>,
  ) => void | Promise<void>;
  readonly onWorkspaceTestMerge?: (
    event: Extract<MachineStreamEvent, { type: 'workspace.test_merge' }>,
  ) => void | Promise<void>;
  readonly onAccountLoginStart?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.login.start' }>,
  ) => void | Promise<void>;
  readonly onAccountLoginCode?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.login.code' }>,
  ) => void | Promise<void>;
  readonly onAccountLoginCancel?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.login.cancel' }>,
  ) => void | Promise<void>;
  readonly onRuntimeUpdate?: (
    event: Extract<MachineStreamEvent, { type: 'runtime.update' }>,
  ) => void | Promise<void>;
  readonly onRunnerUpdate?: (
    event: Extract<MachineStreamEvent, { type: 'runner.update' }>,
  ) => void | Promise<void>;
  readonly onRuntimeCheckUpdates?: (
    event: Extract<MachineStreamEvent, { type: 'runtime.check-updates' }>,
  ) => void | Promise<void>;
  readonly onRuntimeReconcile?: (
    event: Extract<MachineStreamEvent, { type: 'runtime.reconcile' }>,
  ) => void | Promise<void>;
  readonly onAcpAgentAdd?: (
    event: Extract<MachineStreamEvent, { type: 'acp.agent.add' }>,
  ) => void | Promise<void>;
  readonly onAcpAgentRemove?: (
    event: Extract<MachineStreamEvent, { type: 'acp.agent.remove' }>,
  ) => void | Promise<void>;
  readonly onDesktopInstall?: (
    event: Extract<MachineStreamEvent, { type: 'machine.desktop.install' }>,
  ) => void | Promise<void>;
  readonly onDesktopPermissionSettings?: (
    event: Extract<MachineStreamEvent, { type: 'machine.desktop.permission_settings' }>,
  ) => void | Promise<void>;
  readonly onDesktopStartDriver?: (
    event: Extract<MachineStreamEvent, { type: 'machine.desktop.start_driver' }>,
  ) => void | Promise<void>;
  readonly onOwnBrowserCheck?: (
    event: Extract<MachineStreamEvent, { type: 'machine.own_browser.check' }>,
  ) => void | Promise<void>;
  readonly onPtyOpen?: (
    event: Extract<MachineStreamEvent, { type: 'machine.pty.open' }>,
  ) => void | Promise<void>;
  readonly onPtyClose?: (
    event: Extract<MachineStreamEvent, { type: 'machine.pty.close' }>,
  ) => void | Promise<void>;
  readonly onSpeechModel?: (
    event: Extract<MachineStreamEvent, { type: 'machine.speech_model' }>,
  ) => void | Promise<void>;
  readonly onTranscribeOpen?: (
    event: Extract<MachineStreamEvent, { type: 'machine.transcribe.open' }>,
  ) => void | Promise<void>;
  readonly onWorkerInput?: (
    event: Extract<MachineStreamEvent, { type: 'oar.worker.input' }>,
  ) => void | Promise<void>;
  readonly onModelCheck?: (
    event: Extract<MachineStreamEvent, { type: 'machine.model.check' }>,
  ) => void | Promise<void>;
  readonly onWorktreesRemove?: (
    event: Extract<MachineStreamEvent, { type: 'machine.worktrees.remove' }>,
  ) => void | Promise<void>;
  readonly onDiskCleanup?: (
    event: Extract<MachineStreamEvent, { type: 'machine.disk.cleanup' }>,
  ) => void | Promise<void>;
  readonly onAppStart?: (
    event: Extract<MachineStreamEvent, { type: 'machine.app.start' }>,
  ) => void | Promise<void>;
  readonly onAppStop?: (
    event: Extract<MachineStreamEvent, { type: 'machine.app.stop' }>,
  ) => void | Promise<void>;
  readonly onAppKeep?: (
    event: Extract<MachineStreamEvent, { type: 'machine.app.keep' }>,
  ) => void | Promise<void>;
  readonly onAppOutput?: (
    event: Extract<MachineStreamEvent, { type: 'machine.app.output' }>,
  ) => void | Promise<void>;
  readonly onScriptWatchStart?: (
    event: Extract<MachineStreamEvent, { type: 'machine.watch.script.start' }>,
  ) => void | Promise<void>;
  readonly onScriptWatchStop?: (
    event: Extract<MachineStreamEvent, { type: 'machine.watch.script.stop' }>,
  ) => void | Promise<void>;
  readonly onAccountSetActive?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.set_active' }>,
  ) => void | Promise<void>;
  readonly onAccountPatch?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.patch' }>,
  ) => void | Promise<void>;
  readonly onAccountOrder?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.order' }>,
  ) => void | Promise<void>;
  readonly onAccountDelete?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.delete' }>,
  ) => void | Promise<void>;
  readonly onAccountRedeemLimitReset?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.redeem_limit_reset' }>,
  ) => void | Promise<void>;
  readonly onAccountRefreshQuota?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.refresh_quota' }>,
  ) => void | Promise<void>;
  readonly onAccountsRefresh?: () => void;
  readonly onAccountEnsureQuotaFresh?: (
    event: Extract<MachineStreamEvent, { type: 'machine.account.ensure_quota_fresh' }>,
  ) => void | Promise<void>;
  readonly onAccountSync?: (event: MachineAccountSyncStreamEvent) => void | Promise<void>;
  readonly onWake?: () => void;
  readonly onShutdown?: () => void;
  readonly onRepoint?: (
    event: Extract<MachineStreamEvent, { type: 'machine.repoint' }>,
  ) => void | Promise<void>;
}

export interface OarWorkerStreamEventHandlerOptions extends OarWorkerStreamCallbackOptions {
  readonly dispatcher: Pick<
    OarWorkerSessionDispatcher,
    'enqueue' | 'input' | 'abort' | 'dispose' | 'stopTask'
  > &
    Partial<Pick<OarWorkerSessionDispatcher, 'control'>>;
  /** Receives normalized computer calls; malformed calls are reported through `onError`. */
  readonly computer?: OarWorkerComputerReceiver;
  readonly onError?: (error: unknown) => void;
}

export function createOarWorkerStreamEventHandler(
  options: OarWorkerStreamEventHandlerOptions,
): (event: MachineStreamEvent) => void {
  const runAsync = (fn: (() => void | Promise<void>) | undefined): void => {
    if (fn === undefined) return;
    try {
      void Promise.resolve(fn()).catch((error: unknown) => options.onError?.(error));
    } catch (error) {
      options.onError?.(error);
    }
  };
  return (event) => {
    switch (event.type) {
      case 'hello':
        options.onHello?.(event.connectionId);
        return;
      case 'wake':
        options.onWake?.();
        return;
      case 'shutdown':
        options.onShutdown?.();
        return;
      case 'machine.repoint':
        runAsync(() => options.onRepoint?.(event));
        return;
      case 'computer': {
        const call = normalizeOarComputerCall(event.call);
        if (call === null) {
          options.onError?.(new Error('malformed OAR computer event'));
          return;
        }
        runAsync(() => options.computer?.dispatch(call));
        return;
      }
      case 'computer.screen':
        runAsync(() => options.onComputerScreen?.(event.channel));
        return;
      case 'computer.clipboard':
        runAsync(() => options.onComputerClipboard?.(event));
        return;
      case 'browser.action':
        runAsync(() => options.onBrowserAction?.(event));
        return;
      case 'browser.ensure':
        runAsync(() => options.onBrowserEnsure?.(event));
        return;
      case 'browser.filechooser.respond':
        runAsync(() => options.onBrowserFileChooserRespond?.(event));
        return;
      case 'machine.tool':
        runAsync(() => options.onMachineTool?.(event));
        return;
      case 'workspace.file.read':
        runAsync(() => options.onWorkspaceFileRead?.(event));
        return;
      case 'workspace.test_merge':
        runAsync(() => options.onWorkspaceTestMerge?.(event));
        return;
      case 'machine.account.login.start':
        runAsync(() => options.onAccountLoginStart?.(event));
        return;
      case 'machine.account.login.code':
        runAsync(() => options.onAccountLoginCode?.(event));
        return;
      case 'machine.account.login.cancel':
        runAsync(() => options.onAccountLoginCancel?.(event));
        return;
      case 'runtime.update':
        runAsync(() => options.onRuntimeUpdate?.(event));
        return;
      case 'runner.update':
        runAsync(() => options.onRunnerUpdate?.(event));
        return;
      case 'runtime.check-updates':
        runAsync(() => options.onRuntimeCheckUpdates?.(event));
        return;
      case 'runtime.reconcile':
        runAsync(() => options.onRuntimeReconcile?.(event));
        return;
      case 'acp.agent.add':
        runAsync(() => options.onAcpAgentAdd?.(event));
        return;
      case 'acp.agent.remove':
        runAsync(() => options.onAcpAgentRemove?.(event));
        return;
      case 'machine.desktop.install':
        runAsync(() => options.onDesktopInstall?.(event));
        return;
      case 'machine.desktop.permission_settings':
        runAsync(() => options.onDesktopPermissionSettings?.(event));
        return;
      case 'machine.desktop.start_driver':
        runAsync(() => options.onDesktopStartDriver?.(event));
        return;
      case 'machine.own_browser.check':
        runAsync(() => options.onOwnBrowserCheck?.(event));
        return;
      case 'machine.pty.open':
        runAsync(() => options.onPtyOpen?.(event));
        return;
      case 'machine.pty.close':
        runAsync(() => options.onPtyClose?.(event));
        return;
      case 'machine.speech_model':
        runAsync(() => options.onSpeechModel?.(event));
        return;
      case 'machine.transcribe.open':
        runAsync(() => options.onTranscribeOpen?.(event));
        return;
      case 'machine.model.check':
        runAsync(() => options.onModelCheck?.(event));
        return;
      case 'machine.worktrees.remove':
        runAsync(() => options.onWorktreesRemove?.(event));
        return;
      case 'machine.disk.cleanup':
        runAsync(() => options.onDiskCleanup?.(event));
        return;
      case 'machine.app.start':
        runAsync(() => options.onAppStart?.(event));
        return;
      case 'machine.app.stop':
        runAsync(() => options.onAppStop?.(event));
        return;
      case 'machine.app.keep':
        runAsync(() => options.onAppKeep?.(event));
        return;
      case 'machine.app.output':
        runAsync(() => options.onAppOutput?.(event));
        return;
      case 'machine.watch.script.start':
        runAsync(() => options.onScriptWatchStart?.(event));
        return;
      case 'machine.watch.script.stop':
        runAsync(() => options.onScriptWatchStop?.(event));
        return;
      case 'machine.account.set_active':
        runAsync(() => options.onAccountSetActive?.(event));
        return;
      case 'machine.account.patch':
        runAsync(() => options.onAccountPatch?.(event));
        return;
      case 'machine.account.order':
        runAsync(() => options.onAccountOrder?.(event));
        return;
      case 'machine.account.delete':
        runAsync(() => options.onAccountDelete?.(event));
        return;
      case 'machine.account.redeem_limit_reset':
        runAsync(() => options.onAccountRedeemLimitReset?.(event));
        return;
      case 'machine.account.refresh_quota':
        runAsync(() => options.onAccountRefreshQuota?.(event));
        return;
      case 'machine.accounts.refresh':
        runAsync(() => options.onAccountsRefresh?.());
        return;
      case 'machine.account.ensure_quota_fresh':
        runAsync(() => options.onAccountEnsureQuotaFresh?.(event));
        return;
      case 'machine.account.sync.prepare':
      case 'machine.account.sync.export':
      case 'machine.account.sync.import':
      case 'machine.account.sync.authorize.start':
      case 'machine.account.sync.authorize.code':
      case 'machine.account.sync.authorize.cancel':
        runAsync(() => options.onAccountSync?.(event));
        return;
      case 'oar.worker':
        options.dispatcher.enqueue(event);
        return;
      case 'oar.worker.input':
        runAsync(() => options.onWorkerInput?.(event));
        options.dispatcher.input(event);
        return;
      case 'oar.worker.abort':
        options.dispatcher.abort(event);
        return;
      case 'oar.worker.dispose':
        options.dispatcher.dispose(event);
        return;
      case 'oar.worker.stopTask':
        options.dispatcher.stopTask(event);
        return;
      case 'oar.worker.control':
        runAsync(() => options.dispatcher.control?.(event));
        return;
      default: {
        const _exhaustive: never = event;
        void _exhaustive;
      }
    }
  };
}
