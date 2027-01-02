import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import process from 'node:process';
import {
  defaultRuntimeProbeTimeoutMs,
  probeAllManagedRuntimes,
  probeManagedRuntime,
} from '@cairn/oar-runtime';
import { createHomeAcpRuntime } from '@cairn/oar-runtime/acp';
import {
  accountVendorOfHarnessRuntime,
  CLIENT_ERROR_CODES,
  MACHINE_API_ROUTES,
  MANAGED_INSTALL_RUNTIME_IDS,
  type MachineOarWorkerCredentialRequest,
  type MachineOarWorkerCredentialResponse,
  type ManagedInstallRuntime,
  machineOarWorkerCredentialResponseSchema,
  type RunnerAutoUpdateReport,
} from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import {
  buildOarWorkerRuntime,
  createOarHostTools,
  hostToolsRunnerCommand,
  nodeCliArgv,
  type WorkerConnectorToolDescriptor,
  waitForServer,
  workerToolTransport,
} from '../engine/cli-worker-tools.js';
import type {
  OarMachineRunnerOptions,
  OarRunnerRelease,
  OarRunnerSelfUpdateControls,
} from '../engine/machine-oar-runner.js';
import { createHelperRuntimeRegistry } from '../engine/oar/helper-crew/readonly-runtime.js';
import { HelperCrewManager, type HelperOptionItem } from '../engine/oar/helper-crew.js';
import {
  backfillHelperSpools,
  createHelperSpoolStore,
  registerHelperWithServer,
  reportHelperStatusOnServer,
  uploadHelperSession,
  waitForHelperSlotOnServer,
} from '../engine/oar/helper-upload.js';
import { createOarPresenceCapabilitiesCollector } from '../engine/oar/presence-capabilities.js';
import { createProviderCatalogCache } from '../engine/oar/provider-catalog-cache.js';
import { isRunnerAccountVendor, RunnerAccountsManager } from '../engine/oar/runner-accounts.js';
import {
  OUTSIDE_USAGE_COMMAND,
  scanOutsideUsageInProcess,
} from '../inventory/usage/outside-usage-process.js';
import {
  createRunnerSelfUpdater,
  type RunnerSelfUpdater,
  readRunnerReleaseVersion,
} from '../updater/index.js';
import type { DaemonConfig } from './config.js';
import { createDesktopController } from './desktop/desktop-stream.js';
import type { DaemonLogger } from './log.js';
import type { StatePaths } from './state.js';
import { createMachineToolService, type MachineToolServiceOptions } from './tools/service.js';

export interface ForegroundRunnerOptionsInput {
  readonly config: DaemonConfig;
  readonly paths: StatePaths;
  readonly logger: DaemonLogger;
  readonly signal: AbortSignal;
  readonly probeCapabilities?: OarMachineRunnerOptions['probeCapabilities'];
  readonly fetchImpl?: typeof fetch;
  readonly managedByDesktop?: boolean;
  readonly machineToolsOptions?: Partial<
    Omit<MachineToolServiceOptions, 'serverUrl' | 'profilesRoot'>
  >;
}

const MANAGED_BY_DESKTOP_REPORT: RunnerAutoUpdateReport = {
  supported: false,
  state: 'unsupported',
  reason: 'managed-by-desktop',
};

function runnerRelease(updater: RunnerSelfUpdater | null): OarRunnerRelease {
  return {
    version: readRunnerReleaseVersion(),
    autoUpdate: () => (updater === null ? MANAGED_BY_DESKTOP_REPORT : updater.report()),
  };
}

function optionalNonNegativeMs(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function foregroundRunnerOptions(
  input: ForegroundRunnerOptionsInput,
): OarMachineRunnerOptions {
  const runner = hostToolsRunnerCommand();
  let isIdleImpl = () => true;
  let activeTaskCountImpl = () => 0;
  let pauseClaimsImpl = () => {};
  let resumeClaimsImpl = () => {};
  let exitForSwapImpl = (_code: number) => {};
  let onStateChangeImpl = () => {};
  let onDesktopChangeImpl = () => {};
  const desktop = createDesktopController({
    cairnHome: input.paths.home,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    log: (line) => input.logger.machine(line),
    onStateChange: () => {
      onStateChangeImpl();
      onDesktopChangeImpl();
    },
  });
  const machineTools = createMachineToolService({
    serverUrl: input.config.serverUrl,
    profilesRoot: join(input.paths.home, 'browser-profiles'),
    cairnHome: input.paths.home,
    log: (line) => input.logger.machine(line),
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    resolveDesktop: () => desktop.resolveToolDriver(),
    mcpClient: desktop.mcpClient,
    ...input.machineToolsOptions,
  });
  const managed = input.managedByDesktop === true;
  const probationMs = optionalNonNegativeMs(process.env.CAIRN_SELF_UPDATE_PROBATION_MS);
  const updater = managed
    ? null
    : createRunnerSelfUpdater({
        cairnHome: input.paths.home,
        currentVersion: readRunnerReleaseVersion(),
        isIdle: () => isIdleImpl(),
        activeTaskCount: () => activeTaskCountImpl(),
        pauseClaims: () => pauseClaimsImpl(),
        resumeClaims: () => resumeClaimsImpl(),
        exitForSwap: (code) => exitForSwapImpl(code),
        onStateChange: () => onStateChangeImpl(),
        log: (line) => input.logger.machine(line),
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
        ...(probationMs !== undefined ? { probationMs } : {}),
      });
  const credentialTransport = workerToolTransport(input.config, input.paths, input.fetchImpl);
  const fetchCredential = waitForServer<
    MachineOarWorkerCredentialRequest,
    MachineOarWorkerCredentialResponse
  >(
    async (request) =>
      machineOarWorkerCredentialResponseSchema.parse(
        await credentialTransport.post(MACHINE_API_ROUTES.oarCredential, request),
      ),
    input.signal,
  );
  const helperSpool = createHelperSpoolStore(input.paths.home);
  void backfillHelperSpools({
    store: helperSpool,
    transport: credentialTransport,
    signal: input.signal,
    onError: (error) =>
      input.logger.machine(
        `helper spool backfill: ${error instanceof Error ? error.message : String(error)}`,
      ),
  });
  const acpRuntime = createHomeAcpRuntime(input.paths.home);
  const catalogCache = createProviderCatalogCache({
    filePath: join(input.paths.home, 'provider-catalog-cache.json'),
    log: (line) => input.logger.machine(line),
  });
  const accounts = new RunnerAccountsManager({
    home: input.paths.home,
    log: (line) => input.logger.machine(line),
    catalogCache,
    ...(input.probeCapabilities !== undefined ? { disableHostProbes: true } : {}),
  });
  const runtimeBinaries = new Map<string, string>();
  const envForManagedRuntime = (runtimeId: string) =>
    isRunnerAccountVendor(runtimeId) ? accounts.resolveProbeEnv(runtimeId) : undefined;
  const recordInstallation = (
    runtime: ManagedInstallRuntime,
    snapshot: { readonly kind: string; readonly command?: string } | undefined,
  ): void => {
    if (snapshot?.kind === 'available' && typeof snapshot.command === 'string') {
      runtimeBinaries.set(runtime, snapshot.command);
    } else {
      runtimeBinaries.delete(runtime);
    }
  };
  const isManagedRuntime = (runtimeId: string): runtimeId is ManagedInstallRuntime =>
    (MANAGED_INSTALL_RUNTIME_IDS as readonly string[]).includes(runtimeId);
  return {
    config: input.config,
    paths: input.paths,
    logger: input.logger,
    signal: input.signal,
    release: runnerRelease(updater),
    ...(updater !== null
      ? {
          selfUpdate: {
            updater,
            wireControls(control: OarRunnerSelfUpdateControls) {
              isIdleImpl = control.isIdle;
              if (control.activeTaskCount !== undefined)
                activeTaskCountImpl = control.activeTaskCount;
              pauseClaimsImpl = control.pauseClaims;
              resumeClaimsImpl = control.resumeClaims;
              exitForSwapImpl = control.exitForSwap;
              onStateChangeImpl = control.onStateChange;
            },
          },
        }
      : {}),
    scanOutsideUsage: (since, signal) =>
      scanOutsideUsageInProcess({
        command: {
          command: nodeExecPath(),
          args: nodeCliArgv(process.argv[1] ?? '', [OUTSIDE_USAGE_COMMAND]),
        },
        cairnDirs: [input.paths.home, input.paths.workspacesDir],
        cachePath: join(input.paths.home, 'outside-usage-cache.db'),
        since,
        signal,
        log: (line) => input.logger.machine(line),
      }),
    probeCapabilities:
      input.probeCapabilities ??
      createOarPresenceCapabilitiesCollector({
        signal: input.signal,
        acp: acpRuntime,
        catalogCache,
        resolveRuntimeBinary: (runtimeId) => runtimeBinaries.get(runtimeId),
        envForRuntime: (runtimeId) => {
          const vendor = runtimeId === 'claude-code' ? 'claude' : runtimeId;
          return isRunnerAccountVendor(vendor) ? accounts.resolveProbeEnv(vendor) : undefined;
        },
        probeRuntimes: () =>
          probeAllManagedRuntimes({
            timeoutMs: defaultRuntimeProbeTimeoutMs(),
            includeModels: true,
            catalogPolicy: 'core_when_logged_in',
            cairnHome: input.paths.home,
            envForRuntime: envForManagedRuntime,
            onInstallation: recordInstallation,
          }),
        probeOneRuntime: async (runtimeId) =>
          isManagedRuntime(runtimeId)
            ? await probeManagedRuntime(runtimeId, {
                timeoutMs: defaultRuntimeProbeTimeoutMs(),
                includeModels: true,
                catalogPolicy: 'core_when_logged_in',
                forceRefresh: true,
                cairnHome: input.paths.home,
                envForRuntime: envForManagedRuntime,
                onInstallation: recordInstallation,
              })
            : undefined,
        onRuntimesUpdate: () => {
          onDesktopChangeImpl();
        },
      }),
    machineTools,
    desktop,
    bindDesktopStateChange(onChange) {
      onDesktopChangeImpl = onChange;
    },
    accounts,
    fetchCredential,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    worker: buildOarWorkerRuntime({
      home: input.paths.home,
      accounts,
      acpRuntime,
      runnerCommand: runner.command,
      runnerArgs: runner.args,
      fetchCredential,
      createTools: async (worker, live) => {
        let connectorTools: WorkerConnectorToolDescriptor[] = [];
        try {
          const listed = await credentialTransport.post<{
            tools?: WorkerConnectorToolDescriptor[];
          }>(MACHINE_API_ROUTES.oarConnectors, {
            sessionId: worker.sessionId,
            runEpoch: live.runEpoch(),
          });
          connectorTools = Array.isArray(listed.tools) ? listed.tools : [];
        } catch {
          connectorTools = [];
        }
        const helpersEnabled = worker.helperPolicy !== 'none';
        let helperCrew: HelperCrewManager | undefined;
        let workerTools: readonly import('../engine/oar/mcp.js').HostToolDefinition[] = [];
        if (helpersEnabled) {
          const runtimesRegistry = createHelperRuntimeRegistry(acpRuntime);
          const reportHelperError = (error: unknown) =>
            input.logger.machine(
              `helper of ${worker.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          helperCrew = new HelperCrewManager({
            parentSessionId: worker.sessionId,
            parentCwd: worker.cwd,
            ...(worker.runtime !== undefined ? { parentRuntime: worker.runtime } : {}),
            ...(worker.accountId !== undefined ? { parentAccountId: worker.accountId } : {}),
            accounts,
            helperMcp: {
              directory: join(input.paths.home, 'oar', 'host-tools'),
              runnerCommand: runner.command,
              runnerArgs: runner.args,
              ...(worker.secretNames !== undefined ? { secretNames: worker.secretNames } : {}),
              getTools: () => [...workerTools, ...(live.getStdioMcpTools?.() ?? [])],
            },
            subagentsOptions: {
              cwd: worker.cwd,
              runtimes: runtimesRegistry,
            },
            registerHelper: (helper) =>
              registerHelperWithServer(credentialTransport, {
                parentSessionId: worker.sessionId,
                parentRunEpoch: live.runEpoch(),
                helperKey: randomUUID(),
                runtime: helper.runtime,
                workspaceMode: helper.workspaceMode === 'worktree' ? 'own' : 'shared',
                onError: reportHelperError,
              }),
            waitHelperSlot: (sessionId, signal) =>
              waitForHelperSlotOnServer(credentialTransport, sessionId, signal, {
                onError: reportHelperError,
              }),
            reportHelperStatus: (sessionId, status) =>
              reportHelperStatusOnServer(credentialTransport, {
                sessionId,
                runEpoch: live.runEpoch(),
                status,
                onError: reportHelperError,
              }),
            uploadHelper: (helper) =>
              uploadHelperSession({
                transport: credentialTransport,
                parentSessionId: worker.sessionId,
                parentRunEpoch: live.runEpoch(),
                helperKey: randomUUID(),
                runtime: helper.runtime,
                workspaceMode: helper.workspaceMode === 'worktree' ? 'own' : 'shared',
                session: helper.session,
                sessionId: helper.serverSessionId,
                spool: helperSpool,
                onClosedByServer: helper.stop,
                onError: reportHelperError,
              }),
            onError: reportHelperError,
            listOptions: async (): Promise<readonly HelperOptionItem[]> => {
              try {
                const probed = await probeAllManagedRuntimes({
                  timeoutMs: process.platform === 'win32' ? 15_000 : 5_000,
                  includeModels: true,
                  catalogPolicy: 'core_when_logged_in',
                  envForRuntime: (runtimeId) => {
                    const vendor = accountVendorOfHarnessRuntime(runtimeId);
                    return vendor !== null && isRunnerAccountVendor(vendor)
                      ? accounts.resolveProbeEnv(vendor)
                      : undefined;
                  },
                });
                return probed
                  .filter((entry) => entry.installState === 'available')
                  .map((entry) => ({
                    runtime: entry.runtime,
                    available: entry.authState !== 'logged_out',
                    ...(entry.models !== undefined && entry.models.length > 0
                      ? { models: entry.models.map((m) => m.id) }
                      : {}),
                  }));
              } catch {
                return [];
              }
            },
            admitHelper: () => {
              if (live.isClosed()) {
                return {
                  allowed: false,
                  code: CLIENT_ERROR_CODES.sessionClosed,
                  reason: 'Parent worker session is closed.',
                };
              }
              return { allowed: true };
            },
          });
          live.onDispose?.(() => helperCrew?.closeAll());
        }
        const onSessionClosed = () => {
          void helperCrew?.closeAll();
          live.onSessionClosed();
        };
        workerTools = createOarHostTools(
          input.config,
          input.paths,
          {
            cwd: worker.cwd,
            sessionId: worker.sessionId,
            runEpoch: live.runEpoch,
            isClosed: live.isClosed,
            onSessionClosed,
          },
          machineTools,
          {
            connectorTools,
            ...(helperCrew !== undefined ? { helperCrew } : {}),
          },
        );
        return workerTools;
      },
    }),
  };
}
