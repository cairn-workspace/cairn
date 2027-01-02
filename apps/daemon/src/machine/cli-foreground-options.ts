import { join } from 'node:path';
import process from 'node:process';
import {
  defaultRuntimeProbeTimeoutMs,
  probeAllManagedRuntimes,
  probeManagedRuntime,
} from '@cairn/oar-runtime';
import { createHomeAcpRuntime } from '@cairn/oar-runtime/acp';
import {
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
import { createOwnBrowserController } from './browser/own-browser-mcp.js';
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
  let onOwnBrowserChangeImpl = () => {};
  const desktop = createDesktopController({
    cairnHome: input.paths.home,
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    log: (line) => input.logger.machine(line),
    onStateChange: () => {
      onStateChangeImpl();
      onDesktopChangeImpl();
    },
  });
  const ownBrowser = createOwnBrowserController({
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    log: (line) => input.logger.machine(line),
    onStateChange: () => {
      onStateChangeImpl();
      onOwnBrowserChangeImpl();
    },
  });
  const machineTools = createMachineToolService({
    serverUrl: input.config.serverUrl,
    profilesRoot: join(input.paths.home, 'browser-profiles'),
    cairnHome: input.paths.home,
    log: (line) => input.logger.machine(line),
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    resolveDesktop: () => desktop.resolveToolDriver(),
    ownBrowser,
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
    ownBrowser,
    bindDesktopStateChange(onChange) {
      onDesktopChangeImpl = onChange;
    },
    bindOwnBrowserStateChange(onChange) {
      onOwnBrowserChangeImpl = onChange;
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
        return createOarHostTools(
          input.config,
          input.paths,
          {
            cwd: worker.cwd,
            sessionId: worker.sessionId,
            runEpoch: live.runEpoch,
            isClosed: live.isClosed,
            onSessionClosed: live.onSessionClosed,
          },
          machineTools,
          { connectorTools },
        );
      },
    }),
  };
}
