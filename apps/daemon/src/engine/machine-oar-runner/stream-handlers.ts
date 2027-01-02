import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { installManagedRuntime } from '@cairn/oar-runtime';
import { acpConfigPath, removeAcpAgent, upsertAcpAgent } from '@cairn/oar-runtime/acp';
import {
  DOUBAO_ACP_AGENT_ID,
  type MachineModelCheckResult,
  normalizeManagedUpdateRuntime,
} from '@cairn/shared';
import { agentBrowserScopeOfScreen } from '@cairn/shared/agent-browser-session';
import { WebSocket } from 'undici';
import {
  createAgentBrowserManaged,
  createChromeManaged,
} from '../../backend/agent-browser-managed.js';
import {
  type AgentBrowserInstall,
  ensureAgentBrowserSession,
  runAgentBrowserAction,
} from '../../machine/browser/agent-browser.js';
import { connectAgentBrowserScreen } from '../../machine/browser/agent-browser-stream.js';
import { defaultBrowserFileChooserBridge } from '../../machine/browser/filechooser-bridge.js';
import type { OwnBrowserController } from '../../machine/browser/own-browser-mcp.js';
import type { MachineClient } from '../../machine/client.js';
import { connectDesktopActs } from '../../machine/desktop/desktop-acts.js';
import {
  type DesktopController,
  writeSystemClipboard,
} from '../../machine/desktop/desktop-stream.js';
import type { DaemonLogger } from '../../machine/log.js';
import { PtySessionManager } from '../../machine/pty/pty-session-manager.js';
import type { ScriptWatches } from '../../machine/script-watches.js';
import type { StatePaths } from '../../machine/state.js';
import { saveMachineJson } from '../../machine/state.js';
import type { TaskApps } from '../../machine/task-apps.js';
import type { MachineToolService } from '../../machine/tools/service.js';
import type { SpeechLibrary } from '../../machine/transcribe/speech-library.js';
import type { LocalTranscribeService } from '../../machine/transcribe/transcribe-service.js';
import { clearBaseBranchGuard } from '../../workspace/base-branch-guard.js';
import { runDiskCleanup } from '../../workspace/disk-cleanup.js';
import {
  createWorkspaceFileService,
  type WorkspaceFileService,
} from '../../workspace/file-read.js';
import type { WorkspaceManager } from '../../workspace/index.js';
import type { WorkspacePortAllocator } from '../../workspace/port-allocator.js';
import { testMergeWorkspace } from '../../workspace/test-merge.js';
import { removeWorktreeById, startWorktreeReporter } from '../../workspace/worktree-catalog.js';
import { createAccountSyncAgent } from '../oar/account-sync-agent.js';
import { startClaudeSetupToken } from '../oar/claude-setup-token.js';
import { checkModelOnce } from '../oar/model-check.js';
import type { OarPresenceCapabilities } from '../oar/presence-capabilities.js';
import {
  AccountQuotaRefreshRefusalError,
  refusalForQuotaRefreshResult,
} from '../oar/runner-accounts/quota-refresh.js';
import {
  isRunnerAccountVendor,
  type RunnerAccountsManager,
  type RunnerAccountVendor,
} from '../oar/runner-accounts.js';
import type { OarWorkerMachineStreamOptions } from '../oar/worker-stream.js';
import { cleanupPiAgentDir } from '../oar-runtime-env.js';
import { runAccountChange } from './account-change-helper.js';
import type { PresenceController } from './presence.js';
import {
  type CachedAccountProber,
  messageOf,
  type OarMachineRunnerOptions,
  type OarRunnerSelfUpdateWiring,
} from './types.js';
import { closeWsSafely as closeWs } from './ws-close.js';

function resolveAgentBrowserInstall(cairnHome: string): AgentBrowserInstall {
  const browserManaged = createAgentBrowserManaged({ cairnHome });
  const chromeManaged = createChromeManaged({ cairnHome });
  const envBin = process.env.AGENT_BROWSER_BINARY?.trim();
  const bin =
    (envBin !== undefined && envBin !== '' ? envBin : undefined) ??
    browserManaged.current()?.binPath ??
    'agent-browser';
  const envChrome = process.env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
  const chrome =
    (envChrome !== undefined && envChrome !== '' ? envChrome : undefined) ??
    chromeManaged.current()?.binPath ??
    (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : '');
  return { binary: bin, chrome, profilesRoot: join(cairnHome, 'browser-profiles') };
}

export interface RunnerStreamHandlers {
  readonly ptySessions: PtySessionManager;
  readonly workspaceFiles: WorkspaceFileService;
  readonly presentFreshAccounts: () => void;
  readonly presentObservedAccounts: () => void;
  readonly refreshWorktrees: () => void;
  readonly isControlRelayActive: () => boolean;
  readonly isRelaysIdle: () => boolean;
  readonly callbacks: Pick<
    OarWorkerMachineStreamOptions,
    | 'onComputerScreen'
    | 'onBrowserAction'
    | 'onBrowserEnsure'
    | 'onBrowserFileChooserRespond'
    | 'onComputerClipboard'
    | 'onMachineTool'
    | 'onWorkspaceFileRead'
    | 'onWorkspaceTestMerge'
    | 'onAccountLoginStart'
    | 'onAccountLoginCode'
    | 'onAccountLoginCancel'
    | 'onRuntimeUpdate'
    | 'onRunnerUpdate'
    | 'onRuntimeCheckUpdates'
    | 'onRuntimeReconcile'
    | 'onAcpAgentAdd'
    | 'onAcpAgentRemove'
    | 'onDesktopInstall'
    | 'onOwnBrowserCheck'
    | 'onDesktopPermissionSettings'
    | 'onDesktopStartDriver'
    | 'onPtyOpen'
    | 'onPtyClose'
    | 'onTranscribeOpen'
    | 'onSpeechModel'
    | 'onAccountSetActive'
    | 'onAccountPatch'
    | 'onModelCheck'
    | 'onWorktreesRemove'
    | 'onDiskCleanup'
    | 'onAppStart'
    | 'onAppStop'
    | 'onAppKeep'
    | 'onAppOutput'
    | 'onScriptWatchStart'
    | 'onScriptWatchStop'
    | 'onAccountsRefresh'
    | 'onAccountOrder'
    | 'onAccountSync'
    | 'onAccountDelete'
    | 'onAccountRedeemLimitReset'
    | 'onAccountRefreshQuota'
    | 'onAccountEnsureQuotaFresh'
    | 'onRepoint'
    | 'onError'
  >;
}

export function createRunnerStreamHandlers(options: {
  readonly paths: StatePaths;
  readonly logger: DaemonLogger;
  readonly signal: AbortSignal;
  readonly machineId: string;
  readonly serverUrl: string;
  readonly authHeader: () => string;
  readonly client: MachineClient;
  readonly desktop: DesktopController;
  readonly ownBrowser?: OwnBrowserController;
  readonly taskApps: TaskApps;
  readonly scriptWatches?: ScriptWatches;
  readonly machineTools: MachineToolService;
  readonly accounts: RunnerAccountsManager;
  readonly accountProber: CachedAccountProber;
  readonly probeCapabilities: () => Promise<OarPresenceCapabilities>;
  readonly presence: PresenceController;
  readonly selfUpdate?: OarRunnerSelfUpdateWiring;
  readonly transcribeService?: LocalTranscribeService;
  readonly speechLibrary?: SpeechLibrary;
  readonly activeSessionIds?: ReadonlySet<string>;
  readonly portAllocator?: WorkspacePortAllocator;
  readonly workspaces?: WorkspaceManager;
  readonly workerAdapter?: NonNullable<OarMachineRunnerOptions['worker']>['adapter'];
  readonly onRepoint?: () => void;
}): RunnerStreamHandlers {
  const ptySessions = new PtySessionManager({
    defaultWorkspacesDir: options.paths.workspacesDir,
    log: (line) => options.logger.machine(line),
  });
  const workspaceFiles: WorkspaceFileService = createWorkspaceFileService({
    keyPath: join(options.paths.home, 'workspace-file.key'),
    log: (line) => options.logger.machine(line),
  });
  const worktreeReporter = startWorktreeReporter({
    workspacesRoot: options.paths.workspacesDir,
    activeSessionIds: options.activeSessionIds ?? new Set<string>(),
    report: (worktrees, signal) =>
      options.client.reportWorktrees(options.machineId, worktrees, signal),
    signal: options.signal,
    log: (line) => options.logger.machine(line),
    autoStart: false,
  });

  let activeScreenRelays = 0;
  let activeControlRelays = 0;
  let activeBrowserActions = 0;
  let activeMachineTools = 0;
  let activePtyRelays = 0;
  let activeTranscribeRelays = 0;

  const reprobeAcpCatalog = async (): Promise<void> => {
    await (options.probeCapabilities as { refresh?: () => Promise<unknown> })
      .refresh?.()
      .catch(() => {});
  };

  const presentFreshAccounts = (): void => {
    options.accountProber.markDirty();
    options.presence.triggerPresenceIfConnected();
  };

  let observedPresenceTimer: ReturnType<typeof setTimeout> | undefined;
  const clearObservedPresenceTimer = (): void => {
    if (observedPresenceTimer !== undefined) {
      clearTimeout(observedPresenceTimer);
      observedPresenceTimer = undefined;
    }
  };
  options.signal.addEventListener('abort', clearObservedPresenceTimer, { once: true });
  const presentObservedAccounts = (): void => {
    options.accountProber.syncObserved?.();
    if (observedPresenceTimer !== undefined) return;
    observedPresenceTimer = setTimeout(() => {
      observedPresenceTimer = undefined;
      options.presence.triggerPresenceIfConnected();
    }, 1_500);
    observedPresenceTimer.unref?.();
  };

  const applyAccountChange = (
    event: { readonly vendor: string; readonly requestId?: string | undefined },
    label: string,
    apply: (vendor: RunnerAccountVendor) => boolean | undefined | Promise<void>,
  ): Promise<void> => runAccountChange(options, event, label, apply);

  const accountSync = createAccountSyncAgent({
    machineId: options.machineId,
    accounts: options.accounts,
    report: (body) => options.client.reportAccountSyncEvent(body, options.signal),
    startSetupToken: async (events) => {
      const command = await options.accounts.installedCommand('claude');
      if (command === null) throw new Error('claude is not installed on this runner');
      return startClaudeSetupToken(
        command,
        options.accounts.vendorEnvFor('claude'),
        join(options.paths.home, 'accounts', 'claude'),
        events,
      );
    },
  });

  const callbacks: RunnerStreamHandlers['callbacks'] = {
    onComputerScreen: async (channel) => {
      activeScreenRelays += 1;
      if (channel.kind === 'control') activeControlRelays += 1;
      let relayFinished = false;
      const finishRelay = () => {
        if (relayFinished) return;
        relayFinished = true;
        activeScreenRelays -= 1;
        if (channel.kind === 'control') activeControlRelays -= 1;
      };
      let conn: Awaited<ReturnType<typeof connectAgentBrowserScreen>> | undefined;
      let directClaimed = false;
      try {
        const wsOrigin = options.serverUrl.replace(/^http/i, 'ws').replace(/\/$/, '');
        const wsUrl = `${wsOrigin}/api/machine/computer-screen/${channel.id}`;
        const lanDirectServer = options.presence.getLanDirectServer();
        if (
          channel.surface === 'desktop' &&
          channel.directToken !== undefined &&
          lanDirectServer !== undefined
        ) {
          lanDirectServer.registerChannel({
            id: channel.id,
            token: channel.directToken,
            expiresAt: channel.expiresAt,
            openStream: () =>
              options.desktop.connectScreen({ kind: channel.kind, signal: options.signal }),
            onConnected: () => {
              directClaimed = true;
              if (conn !== undefined) void conn.close();
            },
          });
        }
        conn =
          channel.kind === 'acts'
            ? connectDesktopActs(options.signal)
            : channel.surface === 'desktop'
              ? await options.desktop.connectScreen({ kind: channel.kind, signal: options.signal })
              : await connectAgentBrowserScreen(
                  {
                    scopeKey: channel.scopeKey,
                    kind: channel.kind,
                    signal: options.signal,
                  },
                  { fileChooserBridge: defaultBrowserFileChooserBridge },
                );
        const liveConn = conn;
        const ws = new WebSocket(wsUrl, {
          protocols: ['binary'],
          headers: { Authorization: options.authHeader() },
        });
        ws.binaryType = 'arraybuffer';
        const closeWebSocket = () => {
          closeWs(ws, options.logger.machine, 'Screen relay ws.close');
          finishRelay();
        };
        liveConn.stream.once('end', closeWebSocket);
        liveConn.stream.once('close', closeWebSocket);
        liveConn.stream.once('error', closeWebSocket);
        ws.addEventListener('open', () => {
          liveConn.stream.on('data', (chunk: Buffer | string) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
            }
          });
        });
        ws.addEventListener('message', (ev) => {
          const data = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer);
          liveConn.stream.write(data);
        });
        ws.addEventListener('close', () => {
          void liveConn.close();
          finishRelay();
        });
        ws.addEventListener('error', () => {
          void liveConn.close();
          finishRelay();
        });
      } catch (error) {
        if (!directClaimed && conn !== undefined) void conn.close();
        finishRelay();
        options.logger.machine(
          `computer-screen failed (${channel.surface}/${channel.kind}): ${error instanceof Error ? error.message : String(error)}`,
        );
        throw error;
      }
    },
    onBrowserAction: async (event) => {
      activeBrowserActions += 1;
      try {
        await runAgentBrowserAction(event.action, {
          session: agentBrowserScopeOfScreen(event.scopeKey),
          install: resolveAgentBrowserInstall(options.paths.home),
          cairnOrigins: [options.serverUrl],
          signal: options.signal,
        });
      } finally {
        activeBrowserActions -= 1;
      }
    },
    onBrowserEnsure: async (event) => {
      activeBrowserActions += 1;
      try {
        const result = await ensureAgentBrowserSession({
          session: agentBrowserScopeOfScreen(event.scopeKey),
          install: resolveAgentBrowserInstall(options.paths.home),
          signal: options.signal,
        });
        const connectionId = options.presence.getActiveConnectionId();
        if (connectionId !== undefined) {
          await options.client.browserEnsureResult?.(
            event.requestId,
            { connectionId, result },
            options.signal,
          );
        }
      } catch (error) {
        const connectionId = options.presence.getActiveConnectionId();
        if (connectionId !== undefined) {
          await options.client.browserEnsureResult?.(
            event.requestId,
            { connectionId, result: { ok: false, error: messageOf(error) } },
            options.signal,
          );
        }
      } finally {
        activeBrowserActions -= 1;
      }
    },
    onBrowserFileChooserRespond: async (event) => {
      await defaultBrowserFileChooserBridge.respond(event);
    },
    onComputerClipboard: async (event) => {
      await writeSystemClipboard(event.text);
    },
    onMachineTool: async (event) => {
      activeMachineTools += 1;
      try {
        const result = await options.machineTools.call(event.tool, event.args, {
          scopeKey: event.scopeKey,
          signal: options.signal,
        });
        const connectionId = options.presence.getActiveConnectionId();
        if (connectionId !== undefined) {
          await options.client.machineToolResult(
            event.requestId,
            { connectionId, result },
            options.signal,
          );
        }
      } finally {
        activeMachineTools -= 1;
      }
    },
    onWorkspaceFileRead: async (event) => {
      const connectionId = options.presence.getActiveConnectionId();
      if (connectionId === undefined) return;
      const result = await workspaceFiles.read(event.workspace, event.path, options.signal);
      await options.client.workspaceFileReply(
        event.requestId,
        { connectionId, result },
        options.signal,
      );
    },
    onWorkspaceTestMerge: async (event) => {
      const connectionId = options.presence.getActiveConnectionId();
      if (connectionId === undefined) return;
      const root = workspaceFiles.rootOf(event.workspace);
      const result =
        root === null
          ? ({ status: 'gone' } as const)
          : await testMergeWorkspace(root, event.baseBranch, event.source);
      await options.client.workspaceTestMergeReply(
        event.requestId,
        { connectionId, result },
        options.signal,
      );
    },
    onAccountLoginStart: async (event) => {
      if (!isRunnerAccountVendor(event.vendor)) {
        await options.client.reportAccountLoginEvent(
          {
            loginId: event.loginId,
            vendor: event.vendor,
            state: 'failed',
            error: `Unsupported runner vendor: ${event.vendor}`,
          },
          options.signal,
        );
        return;
      }
      await options.accounts.startLogin({
        loginId: event.loginId,
        vendor: event.vendor,
        ...(event.label !== undefined ? { label: event.label } : {}),
        ...(event.accountId !== undefined ? { accountId: event.accountId } : {}),
        ...(event.mode !== undefined ? { mode: event.mode } : {}),
        onEvent: async (ev) => {
          if (ev.state === 'completed') {
            if (event.vendor === DOUBAO_ACP_AGENT_ID) await reprobeAcpCatalog();
            await options.presence.flushPresence();
          }
          await options.client.reportAccountLoginEvent(ev, options.signal);
        },
      });
    },
    onAccountLoginCode: async (event) => {
      options.accounts.submitLoginCode(event.loginId, event.code);
    },
    onAccountLoginCancel: async (event) => {
      options.accounts.cancelLogin(event.loginId);
    },
    onRunnerUpdate: async (event) => {
      const updater = options.selfUpdate?.updater;
      if (updater === undefined) return;
      try {
        await updater.notifyUpdateAvailable(event.targetVersion, {
          updatePolicy: event.updatePolicy ?? 'drain',
          forceRetry: true,
          keepTerminals: event.keepTerminals ?? true,
        });
      } catch (err) {
        options.logger.machine(`runner self-update request failed: ${messageOf(err)}`);
      } finally {
        options.presence.triggerPresenceIfConnected();
      }
    },
    onRuntimeUpdate: async (event) => {
      const target = normalizeManagedUpdateRuntime(event.runtime);
      try {
        const outcome = await installManagedRuntime(target, {
          installOptions: {
            onProgress: (progress) =>
              options.presence.recordRuntimeInstallProgress(target, progress),
          },
        });
        options.presence.recordRuntimeInstallProgress(target, {
          stageIndex: 0,
          totalStages: 1,
          step: 'install',
          phase: outcome.ok ? 'completed' : 'failed',
          ...(outcome.error ? { message: outcome.error } : {}),
        });
        options.logger.machine(
          `managed runtime ${target} ${outcome.action} (ok=${outcome.ok}${outcome.after.version ? ` v${outcome.after.version}` : ''}${outcome.error ? ` err=${outcome.error}` : ''})`,
        );
      } catch (err) {
        options.presence.recordRuntimeInstallProgress(target, {
          stageIndex: 0,
          totalStages: 1,
          step: 'install',
          phase: 'failed',
          message: messageOf(err),
        });
        options.logger.machine(
          `managed runtime ${target} install/update failed: ${messageOf(err)}`,
        );
      } finally {
        options.machineTools.retryProvisioning?.();
        if (target === DOUBAO_ACP_AGENT_ID) await reprobeAcpCatalog();
        options.accountProber.markDirty();
        options.presence.triggerPresenceIfConnected();
      }
    },
    onRuntimeCheckUpdates: async () => {
      options.machineTools.retryProvisioning?.();
      options.presence.triggerPresenceIfConnected();
    },
    onRuntimeReconcile: async (event) => {
      options.presence.handleRuntimeReconcile(event.desiredHarnessVersions);
    },
    onAcpAgentAdd: async (event) => {
      try {
        upsertAcpAgent(acpConfigPath(options.paths.home), event.agent);
        options.logger.machine(`added ACP agent ${event.agent.id} (${event.agent.command})`);
      } catch (err) {
        options.logger.machine(`failed to add ACP agent ${event.agent.id}: ${messageOf(err)}`);
      } finally {
        await reprobeAcpCatalog();
        options.presence.triggerPresenceIfConnected();
      }
    },
    onAcpAgentRemove: async (event) => {
      try {
        removeAcpAgent(acpConfigPath(options.paths.home), event.agentId);
        options.logger.machine(`removed ACP agent ${event.agentId}`);
      } catch (err) {
        options.logger.machine(`failed to remove ACP agent ${event.agentId}: ${messageOf(err)}`);
      } finally {
        await reprobeAcpCatalog();
        options.presence.triggerPresenceIfConnected();
      }
    },
    onDesktopInstall: async () => {
      try {
        await options.desktop.install();
      } finally {
        options.presence.triggerPresenceIfConnected();
      }
    },
    onOwnBrowserCheck: async () => {
      try {
        await options.ownBrowser?.checkNow(options.signal);
      } finally {
        options.presence.triggerPresenceIfConnected();
      }
    },
    onDesktopPermissionSettings: async (event) => {
      await options.desktop.openPermissionSettings(event.permission);
    },
    onDesktopStartDriver: async () => {
      await options.desktop.startDriver();
    },
    onSpeechModel: async (event) => {
      if (event.action === 'install') await options.speechLibrary?.install(event.modelId);
      else options.speechLibrary?.remove(event.modelId);
    },
    onTranscribeOpen: async (event) => {
      const channel = event.channel;
      const service = options.transcribeService;
      if (service === undefined) return;
      activeTranscribeRelays += 1;
      let finished = false;
      const finishRelay = () => {
        if (finished) return;
        finished = true;
        activeTranscribeRelays -= 1;
      };
      try {
        const wsOrigin = options.serverUrl.replace(/^http/i, 'ws').replace(/\/$/, '');
        const wsUrl = `${wsOrigin}/api/machine/transcribe/${channel.id}`;
        const ws = new WebSocket(wsUrl, {
          protocols: ['binary'],
          headers: { Authorization: options.authHeader() },
        });
        ws.binaryType = 'arraybuffer';
        ws.addEventListener('open', () => {
          void service
            .attach(ws, {
              sampleRate: channel.sampleRate,
              channels: channel.channels,
              ...(channel.language !== undefined ? { language: channel.language } : {}),
              ...(channel.model !== undefined ? { model: channel.model } : {}),
              hints: channel.hints,
            })
            .catch((err: unknown) => {
              options.logger.machine(`Transcribe attach failed (${channel.id}): ${messageOf(err)}`);
              closeWs(ws, options.logger.machine, 'Transcribe ws.close', 1011, 'failed');
              finishRelay();
            });
        });
        ws.addEventListener('close', finishRelay);
        ws.addEventListener('error', finishRelay);
      } catch (err) {
        options.logger.machine(`Transcribe relay open failed (${channel.id}): ${messageOf(err)}`);
        finishRelay();
      }
    },
    onPtyOpen: async (event) => {
      const channel = event.channel;
      activePtyRelays += 1;
      let relayFinished = false;
      let detachHook: (() => void) | undefined;
      const finishRelay = () => {
        if (relayFinished) return;
        relayFinished = true;
        activePtyRelays -= 1;
        detachHook?.();
        detachHook = undefined;
      };
      try {
        const wsOrigin = options.serverUrl.replace(/^http/i, 'ws').replace(/\/$/, '');
        const wsUrl = `${wsOrigin}/api/machine/pty/${channel.id}`;
        const ws = new WebSocket(wsUrl, {
          protocols: ['binary'],
          headers: { Authorization: options.authHeader() },
        });
        ws.binaryType = 'arraybuffer';
        ws.addEventListener('open', () => {
          void ptySessions
            .attach(
              {
                sessionKey: channel.sessionKey,
                ...(channel.cwd !== undefined ? { cwd: channel.cwd } : {}),
                ...(channel.cols !== undefined ? { cols: channel.cols } : {}),
                ...(channel.rows !== undefined ? { rows: channel.rows } : {}),
                warmIdleMs: channel.warmIdleMs,
              },
              {
                get readyState() {
                  return ws.readyState;
                },
                send(data) {
                  ws.send(typeof data === 'string' ? data : new Uint8Array(data));
                },
                close(code, reason) {
                  closeWs(ws, options.logger.machine, 'PTY ws.close', code, reason);
                },
              },
            )
            .then((attached) => {
              if (ws.readyState !== WebSocket.OPEN) {
                attached.handleDetach();
                finishRelay();
                return;
              }
              detachHook = attached.handleDetach;
              ws.addEventListener('message', (ev) => {
                const isBinary = typeof ev.data !== 'string';
                const payload = isBinary
                  ? Buffer.from(ev.data as ArrayBuffer)
                  : (ev.data as string);
                attached.handleMessage(payload, isBinary);
              });
            })
            .catch((err: unknown) => {
              options.logger.machine(`PTY attach failed: ${messageOf(err)}`);
              closeWs(ws, options.logger.machine, 'PTY ws.close', 1011, 'pty_attach_failed');
              finishRelay();
            });
        });
        ws.addEventListener('close', finishRelay);
        ws.addEventListener('error', finishRelay);
      } catch (error) {
        finishRelay();
        throw error;
      }
    },
    onPtyClose: async (event) => {
      await ptySessions.closeSession(event.sessionKey, 'server_requested');
    },
    onAccountSetActive: (event) =>
      applyAccountChange(event, 'set_active', (vendor) =>
        options.accounts.setActive(vendor, event.accountId),
      ),
    onAccountPatch: (event) =>
      applyAccountChange(event, 'patch', (vendor) => {
        options.accounts.patchAccount(vendor, event.accountId, {
          ...(event.label !== undefined ? { label: event.label } : {}),
          ...(event.paused !== undefined ? { paused: event.paused } : {}),
          ...(event.limitedUntil !== undefined ? { limitedUntil: event.limitedUntil } : {}),
          ...(event.cooldownUntil !== undefined ? { cooldownUntil: event.cooldownUntil } : {}),
          ...(event.quotaGroup !== undefined ? { quotaGroup: event.quotaGroup } : {}),
          ...(event.suspended !== undefined ? { suspended: event.suspended } : {}),
        });
      }),
    onModelCheck: async (event) => {
      const adapter = options.workerAdapter;
      const result: MachineModelCheckResult =
        adapter?.createClient === undefined
          ? {
              status: 'failed',
              failure: 'invalid',
              detail: 'this runner runs no models',
              latencyMs: null,
            }
          : await checkModelOnce(
              {
                createClient: adapter.createClient,
                ...(adapter.resolveRuntimeEnv !== undefined
                  ? { resolveRuntimeEnv: adapter.resolveRuntimeEnv }
                  : {}),
              },
              event,
            );
      const connectionId = options.presence.getActiveConnectionId();
      if (connectionId === undefined) return;
      await options.client
        .modelCheckReply(event.requestId, { connectionId, result }, options.signal)
        .catch((error: unknown) => {
          options.logger.machine(`model check reply failed: ${messageOf(error)}`);
        });
    },
    onWorktreesRemove: async (event) => {
      const result = await removeWorktreeById({
        workspacesRoot: options.paths.workspacesDir,
        worktreeId: event.worktreeId,
        activeSessionIds: options.activeSessionIds ?? new Set<string>(),
        logger: options.logger,
        onlyIfClean: event.onlyIfClean,
      });
      if (result.status === 'removed') {
        options.portAllocator?.release(event.worktreeId);
        if (!options.activeSessionIds?.has(event.worktreeId)) {
          cleanupPiAgentDir(options.paths.home, event.worktreeId);
          clearBaseBranchGuard(options.paths.home, event.worktreeId);
        }
        worktreeReporter.refresh();
      }
      const connectionId = options.presence.getActiveConnectionId();
      if (connectionId === undefined) return;
      await options.client
        .worktreesRemoveReply(event.requestId, { connectionId, result }, options.signal)
        .catch((error: unknown) => {
          options.logger.machine(`worktree remove reply failed: ${messageOf(error)}`);
        });
    },
    onDiskCleanup: async (event) => {
      let result: { status: 'cleaned'; freedMb: number } | { status: 'failed'; error: string };
      try {
        if (options.workspaces === undefined) {
          result = { status: 'failed', error: 'Workspace manager unavailable' };
        } else {
          const activeSessionIds = options.activeSessionIds ?? new Set<string>();
          let reclaimableConversationIds: string[] = [];
          if (event.groups.includes('worktrees')) {
            const localIds = options.workspaces.listConversationWorkspaces(
              options.paths.workspacesDir,
            );
            if (localIds.length > 0) {
              const res = await options.client.reclaimableWorkspaces(
                options.machineId,
                localIds,
                options.signal,
              );
              reclaimableConversationIds = res.conversationIds;
              await options.taskApps.stopForWorkspaces(reclaimableConversationIds);
            }
          }
          const outcome = await runDiskCleanup({
            paths: options.paths,
            workspaces: options.workspaces,
            groups: event.groups,
            reclaimableConversationIds,
            activeSessionIds,
            onWorktreeRemoved: (id) => {
              options.portAllocator?.release(id);
              if (!activeSessionIds.has(id)) {
                cleanupPiAgentDir(options.paths.home, id);
                clearBaseBranchGuard(options.paths.home, id);
              }
            },
            signal: options.signal,
          });
          if (outcome.removedWorktreeIds.length > 0) {
            worktreeReporter.refresh();
          }
          options.presence.invalidateCleanupCache();
          options.presence.triggerPresenceIfConnected();
          result = { status: 'cleaned', freedMb: outcome.freedMb };
        }
      } catch (error) {
        result = { status: 'failed', error: messageOf(error).slice(0, 500) };
      }
      const connectionId = options.presence.getActiveConnectionId();
      if (connectionId === undefined) return;
      await options.client
        .diskCleanupReply(event.requestId, { connectionId, result }, options.signal)
        .catch((error: unknown) => {
          options.logger.machine(`disk cleanup reply failed: ${messageOf(error)}`);
        });
    },
    onAppStart: (event) => options.taskApps.start(event),
    onAppStop: (event) => options.taskApps.stop(event.todoId),
    onAppKeep: (event) => options.taskApps.keep(event.todoId),
    onAppOutput: async (event) => {
      const connectionId = options.presence.getActiveConnectionId();
      if (connectionId === undefined) return;
      const result = { lines: options.taskApps.output(event.todoId) };
      await options.client
        .appOutputReply(event.requestId, { connectionId, result }, options.signal)
        .catch((error: unknown) => {
          options.logger.machine(`web app output reply failed: ${messageOf(error)}`);
        });
    },
    onScriptWatchStart: (event) => options.scriptWatches?.start(event),
    onScriptWatchStop: (event) => options.scriptWatches?.stop(event.watchId),
    onAccountsRefresh: presentFreshAccounts,
    onAccountEnsureQuotaFresh: (event) => {
      options.accounts.ensureFreshQuota({
        ...(event.vendor !== undefined ? { vendor: event.vendor } : {}),
        trigger: event.trigger ?? 'panel_open',
        ...(event.accountIds !== undefined ? { accountIds: event.accountIds } : {}),
      });
    },
    onAccountOrder: (event) =>
      applyAccountChange(event, 'order', (vendor) => {
        options.accounts.setOrder(vendor, event.accountIds);
      }),
    onAccountSync: async (event) => {
      try {
        await accountSync(event);
      } catch (error) {
        options.logger.machine(`account sync ${event.type} failed: ${messageOf(error)}`);
      }
    },
    onAccountDelete: (event) =>
      applyAccountChange(event, 'delete', async (vendor) => {
        await options.accounts.deleteAccount(vendor, event.accountId, {
          everywhere: event.everywhere === true,
        });
        if (vendor === DOUBAO_ACP_AGENT_ID) await reprobeAcpCatalog();
      }),
    onAccountRedeemLimitReset: (event) =>
      applyAccountChange(event, 'redeem-limit-reset', (vendor) =>
        options.accounts.redeemLimitReset(vendor, event.accountId, {
          idempotencyKey: event.idempotencyKey,
          ...(event.resetId !== undefined ? { resetId: event.resetId } : {}),
        }),
      ),
    onAccountRefreshQuota: (event) =>
      runAccountChange(
        options,
        event,
        'refresh-quota',
        async (vendor) => {
          const res = await options.accounts.refreshAccountQuota(vendor, event.accountId);
          if (!res.ok) {
            throw new AccountQuotaRefreshRefusalError(
              refusalForQuotaRefreshResult(res),
              res.detail ?? 'Quota refresh failed.',
            );
          }
        },
        { awaitPresence: true },
      ),
    onRepoint: async (event) => {
      let parsed: URL;
      try {
        parsed = new URL(event.serverUrl);
      } catch {
        options.logger.machine(`ignoring malformed repoint URL: ${event.serverUrl}`);
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        options.logger.machine(`ignoring non-http(s) repoint URL: ${event.serverUrl}`);
        return;
      }
      const nextUrl = event.serverUrl.replace(/\/+$/, '');
      const prevUrl = options.serverUrl.replace(/\/+$/, '');
      const fallbackServerUrls = [
        ...new Set(
          (event.fallbackServerUrls ?? [])
            .map((url) => url.trim().replace(/\/+$/, ''))
            .filter((url) => url !== '' && url !== nextUrl),
        ),
      ].slice(0, 8);
      saveMachineJson(options.paths, {
        machineId: event.machineId,
        token: event.token,
        teamId: event.teamId,
        serverUrl: nextUrl,
        ...(fallbackServerUrls.length > 0 ? { fallbackServerUrls } : {}),
        repointedFrom: prevUrl,
      });
      options.logger.machine(`repointed runner from ${prevUrl} to ${nextUrl} (${event.machineId})`);
      options.onRepoint?.();
    },
    onError: (error, sessionId) =>
      options.logger.machine(`OAR worker ${sessionId} failed: ${messageOf(error)}`),
  };

  return {
    ptySessions,
    workspaceFiles,
    presentFreshAccounts,
    presentObservedAccounts,
    refreshWorktrees: worktreeReporter.refresh,
    isControlRelayActive: () => activeControlRelays > 0,
    isRelaysIdle: () =>
      activeScreenRelays === 0 &&
      activePtyRelays === 0 &&
      activeTranscribeRelays === 0 &&
      activeBrowserActions === 0 &&
      activeMachineTools === 0 &&
      options.taskApps.liveCount === 0,
    callbacks,
  };
}
