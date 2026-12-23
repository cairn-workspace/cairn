import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createRequire as createTsxRequire } from 'node:module';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  createOarHarnessRegistry,
  defaultRuntimeProbeTimeoutMs,
  ensureStandardCliPathsInEnv,
  probeAllManagedRuntimes,
} from '@cairn/oar-runtime';
import { createAcpOarClient, createHomeAcpRuntime } from '@cairn/oar-runtime/acp';
import { isOarSessionCloseRejection } from '@cairn/oar-runtime/record-pump';
import {
  ASK_USER_TOOL_INPUT_SCHEMA,
  askUserQuestionSchema,
  BRAND,
  CLIENT_ERROR_CODES,
  ENV_VARS,
  MACHINE_API_ROUTES,
  machineOarWorkerCredentialResponseSchema,
  OAR_WORKER_ASK_PARKED_REASON,
  PROVIDER_COMMAND_NOTICE,
  type RunnerAutoUpdateReport,
  sleep,
} from '@cairn/shared';
import { runLocalApiCommand } from '@cairn/shared/local-api-command';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import { runPasswordCommand } from '@cairn/shared/owner-password';
import { parentPidFromEnv, watchParentProcess } from '@cairn/shared/parent-watch';
import { readDeviceKey } from '@cairn/shared/runner-credential';
import {
  acquireRunnerLockWaiting,
  releaseRunnerLock,
  runnerAlreadyServingMessage,
} from '@cairn/shared/runner-lock';
import { runTokenCommand } from '@cairn/shared/token-command';
import { Command } from 'commander';
import { prepareFileAttachment } from './attach-file.js';
import { shutdownDaemonOtel } from './backend/otel.js';
import {
  type DaemonConfig,
  type DaemonConfigInput,
  loadDaemonConfig,
  WorkspacesDirError,
} from './config.js';
import { createDesktopController } from './desktop/desktop-stream.js';
import {
  clearLocalVncPassword,
  clearMacUnlockCredentials,
  getMacUnlockStatus,
  hasLocalVncPassword,
  saveLocalVncPassword,
  saveMacUnlockCredentials,
} from './desktop/mac-vnc-credentials.js';
import { startDesktopHostServer } from './desktop-host/service.js';
import { realDoctorEnv, runDoctorCommand } from './doctor.js';
import { migrateLegacyRunnerWrapper } from './legacy-wrapper.js';
import { createDaemonLogger, type DaemonLogger } from './log.js';
import { RunnerAccess } from './machine-credential.js';
import { machineNameSuffix, pendingEnrollment, readPendingApproval } from './machine-enroll.js';
import {
  connectOarMachineRunner,
  type OarMachineRunnerOptions,
  type OarRunnerRelease,
  type OarRunnerSelfUpdateControls,
} from './machine-oar-runner.js';
import {
  createMachineToolService,
  type MachineToolService,
  type MachineToolServiceOptions,
} from './machine-tools/service.js';
import { withRunnerProgram } from './mcp-programs.js';
import { runStdioMcpProxyCli } from './mcp-proxy-cli.js';
import { browseLanCairnHosts } from './mdns-discovery.js';
import { createRuntimeEnvResolver, type FetchOarWorkerCredential } from './oar-runtime-env.js';
import { yieldToServer } from './priority.js';
import { ensurePrivateDir } from './private-fs.js';
import { applyServiceEnv, realServiceHost } from './runner-service.js';
import {
  buildHelperHostTools,
  HelperCrewManager,
  type HelperOptionItem,
} from './runtime/oar/helper-crew.js';
import {
  backfillHelperSpools,
  createHelperSpoolStore,
  registerHelperWithServer,
  reportHelperStatusOnServer,
  uploadHelperSession,
  waitForHelperSlotOnServer,
} from './runtime/oar/helper-upload.js';
import { productionOarLifecycleOptions } from './runtime/oar/lifecycle-store.js';
import type { HostToolDefinition } from './runtime/oar/mcp.js';
import { runStdioMcpBridge } from './runtime/oar/mcp-bridge.js';
import { createOarPresenceCapabilitiesCollector } from './runtime/oar/presence-capabilities.js';
import { isRunnerAccountVendor, RunnerAccountsManager } from './runtime/oar/runner-accounts.js';
import {
  createOarRuntimeClientFor,
  type OarWorkerAdapterOptions,
  type OarWorkerHostToolsBridgeOptions,
  runOarWorkerSession,
} from './runtime/oar/worker-adapter.js';
import {
  classifyRunnerInstall,
  createRunnerSelfUpdater,
  type RunnerSelfUpdater,
  readRunnerReleaseVersion,
  readSelfUpdateState,
} from './self-update.js';
import { runSelfUpdateBootstrap } from './self-update-bootstrap.js';
import {
  BOOTSTRAP_ENV,
  BOOTSTRAP_INTERNAL_ERROR_EXIT_CODE,
  BOOTSTRAP_PROTOCOL,
  BOOTSTRAP_SUPERVISOR_ROLE,
  runBootstrapShim,
  writeBootstrapConfirmation,
} from './self-update-shim.js';
import { ensureDaemonShellEnv } from './shell-env.js';
import {
  forgetMachine,
  loadDaemonJson,
  loadMachineJson,
  type StatePaths,
  statePaths,
} from './state.js';
import {
  assertNoTokenInArgv,
  DAEMON_LOG_REDIRECTED_ENV,
  isAlive,
  type RunnerStart,
  runSupervisor,
  serviceManagerFor,
  startRunner,
  stopRunner,
} from './supervisor.js';
import {
  OUTSIDE_USAGE_COMMAND,
  runOutsideUsageScan,
  scanOutsideUsageInProcess,
} from './usage/outside-usage-process.js';
import { DAEMON_VERSION } from './version.js';
import {
  activateWebTools,
  agentReachEnabled,
  ensureWebTools,
  readScrapling,
  runAgentReach,
  setAgentReachEnabled,
} from './web-tools.js';

interface StartOptions {
  foreground?: boolean;
  team?: string;
  name?: string;
  server?: string;
  workspacesDir?: string;
  keepAwakeFile?: string;
  managedByDesktop?: boolean;
}

function configInput(opts: StartOptions): DaemonConfigInput {
  return {
    ...(opts.foreground !== undefined ? { foreground: opts.foreground } : {}),
    ...(opts.team !== undefined ? { teamId: opts.team } : {}),
    ...(opts.name !== undefined ? { name: opts.name } : {}),
    ...(opts.server !== undefined ? { serverUrl: opts.server } : {}),
    ...(opts.workspacesDir !== undefined ? { workspacesDir: opts.workspacesDir } : {}),
  };
}

function passthroughArgv(opts: StartOptions): string[] {
  const argv = ['start', '--foreground'];
  if (opts.team) argv.push('--team', opts.team);
  if (opts.name) argv.push('--name', opts.name);
  if (opts.server) argv.push('--server', opts.server);
  if (opts.workspacesDir) argv.push('--workspaces-dir', opts.workspacesDir);
  if (opts.keepAwakeFile) argv.push('--keep-awake-file', opts.keepAwakeFile);
  if (opts.managedByDesktop) argv.push('--managed-by-desktop');
  return argv;
}

export interface OarWorkerRuntimeOptions {
  /** Runner home; the host-tools socket directory is created beneath it. */
  readonly home: string;
  /** Executable the runtime spawns for the credential-free `mcp-bridge` entry. */
  readonly runnerCommand: string;
  /** Arguments before the fixed `--socket <path>` pair; defaults to `["mcp-bridge"]`. */
  readonly runnerArgs?: readonly string[];
  /** Tools the runner hosts on the private socket; empty until worker host tools land. */
  readonly tools?: readonly HostToolDefinition[];
  /** Session-bound host-tool factory; preferred when a tool depends on the dispatched cwd. */
  readonly createTools?: OarWorkerHostToolsBridgeOptions['createTools'];
  readonly fetchCredential?: FetchOarWorkerCredential;
  readonly resolveRuntimeEnv?: OarWorkerAdapterOptions['resolveRuntimeEnv'];
  /** Runner-local per-vendor account manager; supplies account dir env and strips ambient claude API keys. */
  readonly accounts?: RunnerAccountsManager;
  /** The machine's ACP runtime (`<home>/acp.json`); defaults to the one reading this home. */
  readonly acpRuntime?: Parameters<typeof createAcpOarClient>[0];
}

export interface OarWorkerRuntimeWiring {
  readonly runSession: typeof runOarWorkerSession;
  readonly adapter: Omit<OarWorkerAdapterOptions, 'append' | 'reportStatus'>;
}

/**
 * The worker wiring the foreground runner hands to `connectOarMachineRunner`: a live
 * adapter that runs `runOarWorkerSession`, opens a credential-free host-tools bridge, and
 * restores each session's durable lifecycle from the runner home. Returning the exact stream
 * options it consumes keeps the CLI from silently dropping `worker.adapter` or its lifecycle.
 */
export function buildOarWorkerRuntime(options: OarWorkerRuntimeOptions): OarWorkerRuntimeWiring {
  const resolveRuntimeEnv =
    options.resolveRuntimeEnv ??
    (options.fetchCredential !== undefined
      ? createRuntimeEnvResolver({
          home: options.home,
          fetchCredential: options.fetchCredential,
          ...(options.accounts !== undefined ? { accounts: options.accounts } : {}),
        })
      : undefined);
  const acpClient = createAcpOarClient(options.acpRuntime ?? createHomeAcpRuntime(options.home));
  const fetchCredential = options.fetchCredential;
  const resolveStdioMcpServers: OarWorkerAdapterOptions['resolveStdioMcpServers'] =
    fetchCredential !== undefined
      ? async ({ sessionId, runEpoch }) => {
          try {
            const cred = await fetchCredential({
              sessionId,
              runEpoch,
              requestId: randomUUID(),
            });
            return (cred.stdioMcpServers ?? []).map((spec) =>
              withRunnerProgram(spec, options.home),
            );
          } catch {
            return [];
          }
        }
      : undefined;
  return {
    runSession: runOarWorkerSession,
    adapter: {
      createClient: (runtime) => createOarRuntimeClientFor(runtime, { acpClient }),
      lifecycle: productionOarLifecycleOptions(options.home),
      ...(resolveRuntimeEnv !== undefined ? { resolveRuntimeEnv } : {}),
      ...(resolveStdioMcpServers !== undefined ? { resolveStdioMcpServers } : {}),
      hostToolsBridge: {
        directory: join(options.home, 'oar', 'host-tools'),
        tools: options.tools ?? [],
        ...(options.createTools !== undefined ? { createTools: options.createTools } : {}),
        runnerCommand: options.runnerCommand,
        ...(options.runnerArgs !== undefined ? { runnerArgs: options.runnerArgs } : {}),
      },
    },
  };
}

function resolveTsxLoaderArgs(resolvedCli: string): string[] {
  try {
    return ['--import', pathToFileURL(createTsxRequire(resolvedCli).resolve('tsx')).href];
  } catch {
    return ['--import', 'tsx'];
  }
}

function nodeCliArgv(cliPath: string, rest: readonly string[]): string[] {
  const resolvedCli = resolve(cliPath);
  return resolvedCli.endsWith('.ts')
    ? [...resolveTsxLoaderArgs(resolvedCli), resolvedCli, ...rest]
    : [resolvedCli, ...rest];
}

function hostToolsRunnerCommand(): { command: string; args: readonly string[] } {
  const cliPath = process.argv[1];
  if (cliPath !== undefined && cliPath !== '') {
    return { command: nodeExecPath(), args: nodeCliArgv(cliPath, ['mcp-bridge']) };
  }
  return { command: BRAND.runnerCommandName, args: ['mcp-bridge'] };
}

interface WorkerToolTransport {
  post<T>(path: string, body: unknown): Promise<T>;
}

/** A machine-authenticated host-tool request the server refused; `code` is its typed reason. */
export class HostToolRejectedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    detail: string,
  ) {
    super(
      `host tool request failed (${status})${code !== undefined ? ` ${code}` : ''}: ${detail.slice(0, 500)}`,
    );
    this.name = 'HostToolRejectedError';
  }
}

function rejectionCodeOf(detail: string): string | undefined {
  try {
    const parsed = JSON.parse(detail) as { code?: unknown };
    return typeof parsed.code === 'string' && parsed.code !== '' ? parsed.code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Machine-authenticated transport for the worker host tools. Device-key runners mint a short-lived
 * token through `RunnerAccess`; pairing-token runners keep using the stored machine token.
 */
function workerToolTransport(
  config: DaemonConfig,
  paths: StatePaths,
  fetchBase: typeof fetch = fetch,
): WorkerToolTransport {
  let access: RunnerAccess | undefined;
  return {
    async post<T>(path: string, body: unknown): Promise<T> {
      const machine = loadMachineJson(paths);
      if (machine === null) throw new Error('the runner is not enrolled; host tools cannot post');
      const key = readDeviceKey(paths.home);
      let token = machine.token ?? '';
      let fetchImpl: typeof fetch = fetchBase;
      if (key !== undefined) {
        access ??= new RunnerAccess({
          origin: config.serverUrl,
          machineId: machine.machineId,
          key,
          fetchImpl: fetchBase,
        });
        token = access.bearerHint();
        fetchImpl = access.fetch(fetchBase);
      }
      const response = await fetchImpl(new URL(path, config.serverUrl), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new HostToolRejectedError(response.status, rejectionCodeOf(detail), detail);
      }
      return (await response.json()) as T;
    },
  };
}

export interface WorkerConnectorToolDescriptor {
  name: string;
  description?: string;
  inputSchema: Readonly<Record<string, unknown>>;
  annotations?: Record<string, unknown>;
}

/** The core Worker HostTools mounted on the runner-private OAR host-tools bridge. */
export function createOarHostTools(
  config: DaemonConfig,
  paths: StatePaths,
  worker: {
    cwd: string;
    sessionId: string;
    runEpoch: () => number;
    isClosed: () => boolean;
    onSessionClosed: () => void;
  },
  machineTools?: MachineToolService,
  options?: {
    connectorTools?: readonly WorkerConnectorToolDescriptor[];
    helperCrew?: HelperCrewManager;
  },
): readonly HostToolDefinition[] {
  const transport = workerToolTransport(config, paths);
  const sessionBinding = () => ({ sessionId: worker.sessionId, runEpoch: worker.runEpoch() });
  const requestIdOf = (args: Readonly<Record<string, unknown>>): string =>
    typeof args.requestId === 'string' && args.requestId.trim() !== ''
      ? args.requestId
      : randomUUID();
  const guard = (tool: HostToolDefinition): HostToolDefinition => ({
    ...tool,
    invoke: async (args) => {
      if (worker.isClosed()) throw new Error('this session is closed');
      try {
        return await tool.invoke(args);
      } catch (error) {
        if (error instanceof HostToolRejectedError && isOarSessionCloseRejection(error)) {
          worker.onSessionClosed();
          throw new Error('this session is closed');
        }
        throw error;
      }
    },
  });
  const coreTools: HostToolDefinition[] = [
    {
      name: 'ask_user',
      alwaysLoad: true,
      description:
        'Ask the owner structured questions; delivered as a compact Needs You card and keeps the task waiting for the owner instead of closing as finished. Use this whenever a prototype, options comparison, or plan awaits the owner’s pick or approval. Keep question text concise plain/inline prose only—never embed ![...](attachment:...) tokens, images, or HTML prototypes inside ask_user (call attach_file first and Cairn surfaces attached files in the chat above the card).',
      inputSchema: ASK_USER_TOOL_INPUT_SCHEMA,
      invoke: async (args) => {
        const questions = askUserQuestionSchema.array().min(1).max(4).parse(args.questions);
        const result = await transport.post<{
          answer?: string;
          cancelled?: boolean;
          parked?: boolean;
          reason?: string;
        }>(MACHINE_API_ROUTES.oarQuestions, {
          ...sessionBinding(),
          requestId: requestIdOf(args),
          questions,
        });
        if (result.parked === true) {
          return result.reason ?? OAR_WORKER_ASK_PARKED_REASON;
        }
        if (result.cancelled === true) return 'The owner cancelled this question.';
        return result.answer ?? '';
      },
    },
    {
      name: 'request_approval',
      alwaysLoad: true,
      description: 'Ask the owner to approve a sensitive action; delivered as a Needs You card.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1 },
          type: { type: 'string', minLength: 1 },
          requestId: { type: 'string', minLength: 1 },
        },
        required: [],
      },
      invoke: async (args) => {
        const result = await transport.post<{ approved: boolean }>(
          MACHINE_API_ROUTES.oarApprovals,
          {
            ...sessionBinding(),
            requestId: requestIdOf(args),
            ...(typeof args.text === 'string' ? { text: args.text } : {}),
            ...(typeof args.type === 'string' ? { type: args.type } : {}),
          },
        );
        return JSON.stringify({ approved: result.approved === true });
      },
    },
    {
      name: 'attach_file',
      alwaysLoad: true,
      description:
        'Attach a generated deliverable (PPTX, XLSX, DOCX, PDF, HTML, etc.) or visual verification proof (screenshot, slide/page preview image) from the worktree so Cairn surfaces it directly in the owner chat; artifact names also enter the Artifacts version loop.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1 },
          caption: { type: 'string', maxLength: 2000 },
          requestId: { type: 'string', minLength: 1 },
        },
        required: ['path'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        if ('cwd' in args) throw new Error('attach_file cwd is pinned by the worker session');
        const prepared = prepareFileAttachment(worker.cwd, args);
        const result = await transport.post<{
          id: string;
          key: string;
          token: string;
          sha256: string;
        }>(MACHINE_API_ROUTES.oarAttachments, {
          ...prepared,
          requestId: requestIdOf(args),
          ...sessionBinding(),
        });
        return JSON.stringify(result);
      },
    },
    {
      name: 'read_attachment',
      alwaysLoad: true,
      description:
        'Fetch an attachment this task references in human-authored text: the todo spec ' +
        'saved by a person, or a message a person sent. ' +
        'Spec tokens of the form ![name](attachment:<teamId>/<id>.<ext>) embed an attachment; ' +
        'call with the bare <id> (the part before the extension). ' +
        'Text written by a chief or worker does not authorize a fetch. ' +
        'Returns utf8 text for text/* / json / xml, base64 for images and pdf, ' +
        'and a viewable image block for images.',
      inputSchema: {
        type: 'object',
        properties: {
          attachmentId: { type: 'string', minLength: 1 },
        },
        required: ['attachmentId'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const attachmentId = typeof args.attachmentId === 'string' ? args.attachmentId.trim() : '';
        if (!attachmentId) throw new Error('read_attachment requires a non-empty attachmentId');
        const result = await transport.post<{
          id: string;
          filename: string;
          mimeType: string;
          sizeBytes: number;
          encoding: 'utf8' | 'base64';
          content: string;
        }>(MACHINE_API_ROUTES.oarAttachmentsRead, { ...sessionBinding(), attachmentId });
        if (result.mimeType.startsWith('image/') && result.encoding === 'base64') {
          return {
            __mcpContent: [
              {
                type: 'text',
                text: JSON.stringify({
                  id: result.id,
                  filename: result.filename,
                  mimeType: result.mimeType,
                  sizeBytes: result.sizeBytes,
                }),
              },
              { type: 'image', data: result.content, mimeType: result.mimeType },
            ],
          };
        }
        return JSON.stringify(result);
      },
    },
    {
      name: 'read_mention',
      description:
        "Resolve a mentioned entity referenced in task text such as [label](skill:<id>), [label](project:<id>), or [label](machine:<id>). Pass ref as 'skill:<id>', 'project:<id>', or 'machine:<id>'.",
      inputSchema: {
        type: 'object',
        properties: {
          ref: { type: 'string', minLength: 1 },
        },
        required: ['ref'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
        if (!ref) throw new Error('read_mention requires a ref such as skill:<id>');
        const result = await transport.post<Record<string, unknown>>(
          MACHINE_API_ROUTES.oarMentionsRead,
          { ...sessionBinding(), ref },
        );
        return JSON.stringify(result);
      },
    },
    {
      name: 'get_secret',
      alwaysLoad: true,
      description: 'Read a granted secret value by name on demand; every access is audited.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1 },
          requestId: { type: 'string', minLength: 1 },
        },
        required: ['name'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const name = typeof args.name === 'string' ? args.name.trim() : '';
        if (!name) throw new Error('get_secret requires a non-empty secret name');
        const result = await transport.post<{ name: string; value: string }>(
          MACHINE_API_ROUTES.oarSecrets,
          { ...sessionBinding(), requestId: requestIdOf(args), name },
        );
        return JSON.stringify(result);
      },
    },
  ];
  const connectorTools: HostToolDefinition[] = (options?.connectorTools ?? []).map((tool) => ({
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema,
    ...(tool.annotations !== undefined ? { annotations: tool.annotations as never } : {}),
    invoke: async (args) => {
      const result = await transport.post<{ output: string }>(
        MACHINE_API_ROUTES.oarConnectorsCall,
        {
          ...sessionBinding(),
          requestId: requestIdOf(args),
          toolName: tool.name,
          arguments: args,
        },
      );
      return result.output;
    },
  }));
  const machineHostTools =
    machineTools === undefined
      ? []
      : machineTools.hostTools({
          scopeKey: `browser:worker-${worker.sessionId}`,
          signal: new AbortController().signal,
        });
  const helperTools =
    options?.helperCrew === undefined ? [] : buildHelperHostTools(options.helperCrew);
  return [...coreTools, ...connectorTools, ...machineHostTools, ...helperTools].map(guard);
}

export interface ForegroundRunnerOptionsInput {
  readonly config: DaemonConfig;
  readonly paths: StatePaths;
  readonly logger: DaemonLogger;
  readonly signal: AbortSignal;
  readonly probeCapabilities?: OarMachineRunnerOptions['probeCapabilities'];
  readonly fetchImpl?: typeof fetch;
  /** The desktop app owns this runner's binary; the runner never updates itself. */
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

/** Builds the foreground machine-runner options, including the live OAR worker wiring. */
export function foregroundRunnerOptions(
  input: ForegroundRunnerOptionsInput,
): OarMachineRunnerOptions {
  const runner = hostToolsRunnerCommand();
  let isIdleImpl = () => true;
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
        pauseClaims: () => pauseClaimsImpl(),
        resumeClaims: () => resumeClaimsImpl(),
        exitForSwap: (code) => exitForSwapImpl(code),
        onStateChange: () => onStateChangeImpl(),
        log: (line) => input.logger.machine(line),
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
        ...(probationMs !== undefined ? { probationMs } : {}),
      });
  const credentialTransport = workerToolTransport(input.config, input.paths, input.fetchImpl);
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
  const accounts = new RunnerAccountsManager({
    home: input.paths.home,
    log: (line) => input.logger.machine(line),
    ...(input.probeCapabilities !== undefined ? { disableHostProbes: true } : {}),
  });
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
        since,
        signal,
        log: (line) => input.logger.machine(line),
      }),
    probeCapabilities:
      input.probeCapabilities ??
      createOarPresenceCapabilitiesCollector({
        signal: input.signal,
        acp: acpRuntime,
        envForRuntime: (runtimeId) => {
          const vendor = runtimeId === 'claude-code' ? 'claude' : runtimeId;
          return isRunnerAccountVendor(vendor) ? accounts.resolveProbeEnv(vendor) : undefined;
        },
        probeRuntimes: () =>
          probeAllManagedRuntimes({
            timeoutMs: defaultRuntimeProbeTimeoutMs(),
            includeModels: true,
            envForRuntime: (runtimeId) =>
              isRunnerAccountVendor(runtimeId) ? accounts.resolveProbeEnv(runtimeId) : undefined,
          }),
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
    fetchCredential: async (request) =>
      machineOarWorkerCredentialResponseSchema.parse(
        await credentialTransport.post(MACHINE_API_ROUTES.oarCredential, request),
      ),
    ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
    worker: buildOarWorkerRuntime({
      home: input.paths.home,
      accounts,
      acpRuntime,
      runnerCommand: runner.command,
      runnerArgs: runner.args,
      fetchCredential: async (request) =>
        machineOarWorkerCredentialResponseSchema.parse(
          await credentialTransport.post(MACHINE_API_ROUTES.oarCredential, request),
        ),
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
          // Best-effort: missing/older server, not enrolled, or transient fetch failure.
          // Core host tools must still mount.
          connectorTools = [];
        }
        const helpersEnabled = worker.helperPolicy !== 'none';
        let helperCrew: HelperCrewManager | undefined;
        if (helpersEnabled) {
          const runtimesRegistry = createOarHarnessRegistry();
          const reportHelperError = (error: unknown) =>
            input.logger.machine(
              `helper of ${worker.sessionId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          helperCrew = new HelperCrewManager({
            parentSessionId: worker.sessionId,
            parentCwd: worker.cwd,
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
            envForRuntime: (runtimeId) =>
              isRunnerAccountVendor(runtimeId) ? accounts.resolveProbeEnv(runtimeId) : undefined,
            listOptions: async (): Promise<readonly HelperOptionItem[]> => {
              try {
                const probed = await probeAllManagedRuntimes({
                  timeoutMs: process.platform === 'win32' ? 15_000 : 5_000,
                  includeModels: true,
                  envForRuntime: (runtimeId) =>
                    isRunnerAccountVendor(runtimeId)
                      ? accounts.resolveProbeEnv(runtimeId)
                      : undefined,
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
        return createOarHostTools(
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
      },
    }),
  };
}

function reportStarted(started: RunnerStart): void {
  const cli = BRAND.runnerCommandName;
  if (started.kind === 'failed') {
    process.stderr.write(
      `Could not start ${started.noun} ${started.unit}: ${started.detail}\nSee ${started.logsHint}.\n`,
    );
    process.exitCode = 1;
    return;
  }
  if (started.kind === 'detached') {
    process.stdout.write(`Started in background (pid ${started.pid})\n`);
    if (started.serviceFailure !== null) {
      process.stderr.write(
        `warning: it is not a service, so it will not come back after a reboot or logout (service manager unavailable: ${started.serviceFailure}).\n` +
          `To keep it running, run \`${cli} start --foreground\` under your own process manager (pm2, a container restart policy).\n`,
      );
    }
    return;
  }
  const { noun } = started;
  const { unit, pid, own, state, linger } = started.service;
  const lines = {
    started: own
      ? `Started as ${noun} ${unit} (pid ${pid}); it comes back by itself after a reboot, logout or crash.`
      : `Started your own ${noun} ${unit} (pid ${pid}); ${cli} left its file unchanged.`,
    'already-running': `Already running as ${noun} ${unit} (pid ${pid}).`,
    'options-changed': `Already running as ${noun} ${unit} (pid ${pid}). Run \`${cli} restart\` to apply the new options.`,
    'next-boot': `Already running (pid ${started.legacyPid}) from an older \`${cli} start\`. It now also ${started.returns}; run \`${cli} restart\` to move it under ${noun} ${unit} now.`,
  };
  process.stdout.write(`${lines[state]}\n`);
  if (linger === 'enabled') {
    process.stdout.write(
      `Enabled lingering for ${started.user} so it also starts at boot before you log in.\n`,
    );
  } else if (linger === 'refused') {
    process.stderr.write(
      `It starts when you log in. To start it at boot before anyone logs in, run: sudo loginctl enable-linger ${started.user}\n`,
    );
  } else if (linger === 'login' && state === 'started') {
    process.stdout.write(
      'After a restart it starts when you log in; turn on automatic login if this Mac must come back unattended.\n',
    );
  }
}

function reportStopped(result: Awaited<ReturnType<typeof stopRunner>>): void {
  const { service, noun } = result;
  if (service?.kind === 'removed' && !service.own) {
    process.stdout.write(
      `Stopped and disabled your ${noun} ${service.unit}; ${BRAND.runnerCommandName} left its file in place.\n`,
    );
    return;
  }
  if (service?.kind === 'removed') {
    process.stdout.write(
      `Stopped. It stays off, also after a reboot, until you run \`${BRAND.runnerCommandName} start\`.\n`,
    );
    return;
  }
  if (service?.kind === 'unavailable') {
    process.stderr.write(
      service.removedFile
        ? `warning: the service manager was unreachable, so a Runner it already runs keeps running until the next reboot; ${service.unit} is removed and will not start again.\n`
        : `warning: the service manager was unreachable, so your ${service.unit} stays enabled and may start again after a reboot.\n`,
    );
  }
  process.stdout.write(result.stopped ? 'Stopped\n' : 'Daemon was not running\n');
}

function serviceStatusLine(home: string): string | null {
  const host = realServiceHost();
  const manager = serviceManagerFor(host.platform);
  if (manager === null) return null;
  const status = manager.status(host, home);
  if (status.kind === 'none') {
    return `Service: none; this Runner does not come back after a reboot until you run \`${BRAND.runnerCommandName} start\``;
  }
  if (status.kind === 'unavailable') return `Service: ${status.unit} (service manager unreachable)`;
  if (status.active === 'failed') {
    return `Service: ${status.unit} failed; see ${manager.logsHint(status.unit)}`;
  }
  if (status.enabled === 'enabled')
    return `Service: ${status.unit} (${status.active}, ${manager.returns})`;
  return `Service: ${status.unit} (${status.active}, ${status.enabled})`;
}

export { ensureDaemonShellEnv } from './shell-env.js';

export interface ForegroundRunDeps {
  readonly connectRunner?: typeof connectOarMachineRunner;
  readonly exitProcess?: (code: number) => void;
  readonly lockWaitMs?: number;
}

export async function runForeground(opts: StartOptions, deps?: ForegroundRunDeps): Promise<void> {
  yieldToServer();
  await ensureDaemonShellEnv();
  ensureStandardCliPathsInEnv();
  let config: DaemonConfig;
  try {
    config = loadDaemonConfig(configInput(opts));
  } catch (err) {
    if (err instanceof WorkspacesDirError) {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }
  const paths = statePaths(config.home, config.workspacesDir);
  const logger = createDaemonLogger({
    logFile: paths.daemonLog,
    stdout: process.env[DAEMON_LOG_REDIRECTED_ENV] !== '1',
  });
  ensurePrivateDir(paths.home);
  const lock = await acquireRunnerLockWaiting(config.home, {
    timeoutMs: deps?.lockWaitMs ?? RUNNER_LOCK_WAIT_MS,
  });
  if (!lock.acquired) {
    const message = runnerAlreadyServingMessage(lock.pid);
    process.stderr.write(`${message}\n`);
    logger.raw(message);
    process.exitCode = 1;
    return;
  }
  try {
    process.env[ENV_VARS.home] = config.home;
    activateWebTools(config.home);
    const stopController = new AbortController();
    let stopSignal = () => stopController.abort();
    const done = new Promise<void>((resolve) => {
      stopSignal = () => {
        stopController.abort();
        resolve();
      };
    });
    const onTerm = () => stopSignal();
    const onInt = () => stopSignal();
    process.on('SIGTERM', onTerm);
    process.on('SIGINT', onInt);
    const parentPid = parentPidFromEnv(process.env);
    const stopParentWatch =
      parentPid === null
        ? () => {}
        : watchParentProcess({ pid: parentPid, onDead: () => stopSignal() });
    const keepalive = setInterval(() => {}, 60_000);
    keepalive.unref?.();
    let runner: Awaited<ReturnType<typeof connectOarMachineRunner>> | undefined;
    let runnerOptions: OarMachineRunnerOptions | undefined;
    let swapExitCode: number | null = null;
    try {
      logger.machine(`connecting runner to ${config.serverUrl}`);
      try {
        if (deps?.connectRunner !== undefined) {
          runner = await deps.connectRunner({} as OarMachineRunnerOptions);
        } else {
          runnerOptions = foregroundRunnerOptions({
            config,
            paths,
            logger,
            signal: stopController.signal,
            ...(opts.managedByDesktop ? { managedByDesktop: true } : {}),
          });
          runner = await connectOarMachineRunner(runnerOptions);
        }
      } catch (error) {
        if (!stopController.signal.aborted) throw error;
      }
      if (runner !== undefined) {
        logger.machine(
          `runner online (machineId=${runner.machineId}); streaming ${config.serverUrl}`,
        );
        await Promise.race([done, runner.done]);
        if (runner.selfUpdateExitCode !== null) {
          swapExitCode = runner.selfUpdateExitCode;
          process.exitCode = swapExitCode;
        }
      } else {
        await done;
      }
    } finally {
      stopController.abort();
      if (runner !== undefined) {
        await runner.dispose();
      } else if (runnerOptions !== undefined) {
        await runnerOptions.desktop?.close().catch(() => {});
        await runnerOptions.machineTools.close?.().catch(() => {});
      }
      clearInterval(keepalive);
      process.off('SIGTERM', onTerm);
      process.off('SIGINT', onInt);
      stopParentWatch();
      await shutdownDaemonOtel();
    }
    if (swapExitCode !== null) {
      releaseRunnerLock(config.home);
      (deps?.exitProcess ?? process.exit)(swapExitCode);
      return;
    }
  } finally {
    releaseRunnerLock(config.home);
  }
}

const RUNNER_LOCK_WAIT_MS = 45_000;

export function buildProgram(): Command {
  const program = new Command();
  program
    .name(BRAND.runnerCommandName)
    .description(`${BRAND.runnerCommandName} executor daemon (02 §5.1 command face)`)
    .version(DAEMON_VERSION, '-v, --version');

  program
    .command('start')
    .description(
      'Start the daemon as a service that comes back after a reboot (systemd user unit on Linux, launchd agent on macOS)',
    )
    .option('-f, --foreground', 'run attached (for pm2/systemd/containers)')
    .option('--team <id>', 'team id for non-interactive enroll')
    .option('--name <name>', 'machine name (default hostname)')
    .option('--server <url>', 'server URL')
    .option('--workspaces-dir <dir>', 'persistent workspaces root (parent must exist)')
    .option('--keep-awake-file <path>', 'desktop keep-awake mode file')
    .option(
      '--managed-by-desktop',
      'the desktop app owns this runner binary; never update it in place',
    )
    .action(async (opts: StartOptions) => {
      if (opts.foreground) {
        await runForeground(opts);
        return;
      }
      await ensureDaemonShellEnv();
      let config: DaemonConfig;
      try {
        config = loadDaemonConfig(configInput(opts));
      } catch (err) {
        if (err instanceof WorkspacesDirError) {
          process.stderr.write(`${err.message}\n`);
          process.exitCode = 1;
          return;
        }
        throw err;
      }
      const paths = statePaths(config.home, config.workspacesDir);
      const skipEnrollWait = config.apiKey !== undefined || loadMachineJson(paths) !== null;
      const started = await startRunner({
        home: config.home,
        runnerArgv: passthroughArgv(opts),
        restart: false,
        rewrite: passthroughArgv(opts).length > 2,
        ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
      });
      reportStarted(started);
      if (started.kind !== 'failed' && !skipEnrollWait) {
        await printEnrollmentUrl(paths, config.serverUrl, config.name);
      }
    });

  program
    .command('supervise', { hidden: true })
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .helpOption(false)
    .action(async () => {
      const { home } = loadDaemonConfig({});
      applyServiceEnv(home, process.env);
      await ensureDaemonShellEnv();
      const argv = process.argv.slice(2);
      const idx = argv.indexOf('supervise');
      const runnerArgv = idx >= 0 ? argv.slice(idx + 1) : argv;
      assertNoTokenInArgv(runnerArgv);
      await runSupervisor({ home, runnerArgv });
    });

  program
    .command('mcp-bridge', { hidden: true })
    .description(
      'Run the credential-free stdio MCP bridge the runtime spawns for a host-tools socket',
    )
    .requiredOption('--socket <path>', 'runner host-tools Unix socket path')
    .action(async (opts: { socket: string }) => {
      await runStdioMcpBridge({ socketPath: opts.socket });
    });

  program
    .command(OUTSIDE_USAGE_COMMAND, { hidden: true })
    .requiredOption('--since <ms>', 'count records from this time on', Number)
    .option('--cairn-dir <path...>', 'directories whose runs Cairn already counts')
    .action(async (opts: { since: number; cairnDir?: string[] }) => {
      await runOutsideUsageScan({ since: opts.since, cairnDirs: opts.cairnDir ?? [] });
    });

  program
    .command('mcp-proxy', { hidden: true })
    .description('Proxy stdio MCP JSON-RPC requests to a Cairn-managed remote MCP connector')
    .argument('<slug>', 'MCP connector slug')
    .action(async (slug: string) => {
      await runStdioMcpProxyCli({ slug });
    });

  program
    .command('stop')
    .description('Stop the daemon and keep it off, also after a reboot, until the next start')
    .action(async () => {
      const config = loadDaemonConfig({});
      reportStopped(await stopRunner(config.home));
    });

  program
    .command('restart')
    .description(
      'Restart the daemon; with options, replace the ones it was started with (none keeps them)',
    )
    .option('--server <url>', 'server URL (default: the one this machine enrolled with)')
    .option('--name <name>', 'machine name (default hostname)')
    .option('--team <id>', 'team id for non-interactive enroll')
    .option('--workspaces-dir <dir>', 'persistent workspaces root (parent must exist)')
    .action(async (_opts: StartOptions, cmd: Command) => {
      await ensureDaemonShellEnv();
      const config = loadDaemonConfig(configInput(cmd.opts<StartOptions>()));
      const startOpts = cmd.opts<StartOptions>();
      const paths = statePaths(config.home, config.workspacesDir);
      const skipEnrollWait = config.apiKey !== undefined || loadMachineJson(paths) !== null;
      const started = await startRunner({
        home: config.home,
        runnerArgv: passthroughArgv(startOpts),
        restart: true,
        rewrite: passthroughArgv(startOpts).length > 2,
      });
      reportStarted(started);
      if (started.kind !== 'failed' && !skipEnrollWait) {
        await printEnrollmentUrl(paths, config.serverUrl, config.name);
      }
    });

  program
    .command('logs')
    .description('Print daemon.log (tail); -f follows')
    .option('-f, --follow', 'follow new lines')
    .action(async (opts: { follow?: boolean }) => {
      const config = loadDaemonConfig({});
      const logPath = statePaths(config.home).daemonLog;
      if (!existsSync(logPath)) {
        process.stdout.write('(no daemon.log yet)\n');
        return;
      }
      process.stdout.write(readFileSync(logPath, 'utf8'));
      if (!opts.follow) return;
      let offset = statSync(logPath).size;
      for (;;) {
        await sleep(500);
        if (!existsSync(logPath)) continue;
        const size = statSync(logPath).size;
        if (size > offset) {
          const buf = Buffer.alloc(size - offset);
          const fd = openSync(logPath, 'r');
          readSync(fd, buf, 0, buf.length, offset);
          closeSync(fd);
          process.stdout.write(buf.toString('utf8'));
          offset = size;
        }
      }
    });

  program
    .command('logout')
    .description('Forget this machine locally (server record is kept)')
    .action(async () => {
      const config = loadDaemonConfig({});
      await stopRunner(config.home);
      const forgot = forgetMachine(statePaths(config.home, config.workspacesDir));
      process.stdout.write(
        forgot
          ? 'Forgot this machine (server-side record kept; re-enroll reuses the same machineId)\n'
          : 'Not enrolled\n',
      );
    });

  program
    .command('status')
    .description('Show local machine/daemon state')
    .action(() => {
      const config = loadDaemonConfig({});
      const paths = statePaths(config.home, config.workspacesDir);
      const machine = loadMachineJson(paths);
      const daemon = loadDaemonJson(paths);
      process.stdout.write(
        machine
          ? `Enrolled: machine ${machine.machineId} (team ${machine.teamId}, server ${machine.serverUrl})\n`
          : 'Not enrolled\n',
      );
      if (machine === null) {
        const pending = readPendingApproval(paths);
        if (pending !== null) {
          const suffix = pending.name !== undefined ? machineNameSuffix(pending.name) : '';
          process.stdout.write(`Approve this machine in Cairn: ${pending.url}${suffix}\n`);
          if (pending.code !== undefined) {
            process.stdout.write(`Approval code: ${pending.code}\n`);
          }
        }
      }
      process.stdout.write(
        daemon && isAlive(daemon.pid)
          ? `Running: pid ${daemon.pid} (since ${new Date(daemon.startedAt).toISOString()})\n`
          : 'Not running\n',
      );
      const serviceLine = serviceStatusLine(config.home);
      if (serviceLine !== null) process.stdout.write(`${serviceLine}\n`);
    });

  program
    .command('token')
    .description('Print the server access token and its location; --rotate writes a new one')
    .option('--rotate', 'write a new token to the token file ($CAIRN_HOME/token)')
    .action((opts: { rotate?: boolean }) => {
      const code = runTokenCommand(
        { rotate: opts.rotate === true, command: BRAND.runnerCommandName },
        { env: process.env, writeOut: (text) => process.stdout.write(text) },
      );
      if (code !== 0) process.exitCode = code;
    });

  program
    .command('password')
    .description('Set a new random sign-in password for the server on this machine and print it')
    .action(() => {
      const code = runPasswordCommand({
        env: process.env,
        writeOut: (text) => process.stdout.write(text),
        command: BRAND.runnerCommandName,
      });
      if (code !== 0) process.exitCode = code;
    });

  program
    .command('vnc-password')
    .description('Save, check, or clear the encrypted local macOS Screen Sharing VNC password')
    .argument('<action>', 'status | set | clear')
    .argument('[password]', 'VNC password when action is set')
    .action(async (action: string, password?: string) => {
      if (action === 'status') {
        process.stdout.write((await hasLocalVncPassword()) ? 'configured\n' : 'not configured\n');
        return;
      }
      if (action === 'clear') {
        await clearLocalVncPassword();
        process.stdout.write('cleared\n');
        return;
      }
      if (action === 'set') {
        const value = password ?? process.env.CAIRN_VNC_PASSWORD;
        if (!value) {
          process.stderr.write('Provide a VNC password argument or CAIRN_VNC_PASSWORD\n');
          process.exitCode = 1;
          return;
        }
        await saveLocalVncPassword({ password: value });
        process.stdout.write('saved\n');
        return;
      }
      process.stderr.write(`Unknown action: ${action}\n`);
      process.exitCode = 1;
    });

  program
    .command('macos-unlock')
    .description(
      'Save, check, or clear opt-in local macOS Keychain credentials for automatic ARD screen unlock',
    )
    .argument('<action>', 'status | set | clear')
    .argument('[password]', 'macOS login password when action is set')
    .option('--username <username>', 'macOS short username (defaults to current OS user)')
    .action(async (action: string, password: string | undefined, opts: { username?: string }) => {
      if (action === 'status') {
        const status = await getMacUnlockStatus();
        process.stdout.write(
          status.enabled ? `enabled (${status.username ?? ''})\n` : 'disabled\n',
        );
        return;
      }
      if (action === 'clear') {
        await clearMacUnlockCredentials();
        process.stdout.write('cleared from macOS Keychain\n');
        return;
      }
      if (action === 'set') {
        const value = password ?? process.env.CAIRN_MAC_UNLOCK_PASSWORD;
        if (!value) {
          process.stderr.write('Provide a password argument or CAIRN_MAC_UNLOCK_PASSWORD\n');
          process.exitCode = 1;
          return;
        }
        const saved = await saveMacUnlockCredentials({
          ...(opts.username !== undefined ? { username: opts.username } : {}),
          password: value,
        });
        process.stdout.write(`saved to macOS Keychain (${saved.username})\n`);
        return;
      }
      process.stderr.write(`Unknown action: ${action}\n`);
      process.exitCode = 1;
    });

  program
    .command('local-api')
    .description('Call the loopback Local scripts API using the local state files')
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .helpOption(false)
    .argument('[args...]', 'Local API subcommand and arguments')
    .action(async (args: string[]) => {
      const code = await runLocalApiCommand(args, {
        command: BRAND.runnerCommandName,
        env: process.env,
        writeOut: (text) => process.stdout.write(text),
        writeErr: (text) => process.stderr.write(text),
      });
      if (code !== 0) process.exitCode = code;
    });

  program
    .command('doctor')
    .description('Check whether this machine is ready to run Cairn tasks')
    .option('--json', 'print the result as JSON')
    .action((opts: { json?: boolean }) => {
      const code = runDoctorCommand(opts, {
        env: realDoctorEnv(),
        writeOut: (text) => process.stdout.write(text),
      });
      if (code !== 0) process.exitCode = code;
    });

  program
    .command('version')
    .description('Print the daemon version')
    .action(() => {
      process.stdout.write(`${DAEMON_VERSION}\n`);
    });

  program
    .command('provider')
    .description('Provider management notice')
    .action(() => {
      process.stdout.write(`${PROVIDER_COMMAND_NOTICE}\n`);
    });

  const webTools = program
    .command('web-tools')
    .description('Public-web tools and optional platform channels');
  webTools
    .command('install')
    .description('Install or repair Scrapling HTTP fetching (no browsers)')
    .action(async () => {
      const { home } = loadDaemonConfig({});
      await ensureWebTools(home, (message) => process.stdout.write(`${message}\n`));
      if (!(await readScrapling(home))) process.exitCode = 1;
    });
  webTools
    .command('agent-reach')
    .description('Opt in to Agent Reach; leaves existing tools and logins untouched')
    .argument('[args...]', 'Agent Reach command, such as doctor or add <channel>')
    .option('--enable', 'install if missing and enable channel discovery')
    .option('--disable', 'disable discovery without uninstalling')
    .action(async (args: string[], opts: { enable?: boolean; disable?: boolean }) => {
      const { home } = loadDaemonConfig({});
      if (opts.enable && opts.disable) throw new Error('Choose --enable or --disable');
      if (opts.enable || opts.disable) await setAgentReachEnabled(home, opts.enable === true);
      if (args.length > 0) {
        process.stdout.write(await runAgentReach(home, args));
        return;
      }
      process.stdout.write(`Agent Reach: ${agentReachEnabled(home) ? 'enabled' : 'disabled'}\n`);
      if (opts.enable)
        process.stdout.write(
          `Restart the Runner. Then run ${BRAND.runnerCommandName} web-tools agent-reach doctor; add only the channel you need with ${BRAND.runnerCommandName} web-tools agent-reach add <channel> and follow its setup/login instructions. No channel is logged in automatically.\n`,
        );
      if (opts.disable)
        process.stdout.write(
          'Restart the Runner. Installed tools, skills and credentials were not removed.\n',
        );
    });

  program
    .command('discover')
    .description('Discover Cairn hosts on the local network via mDNS (_cairn._tcp.local.)')
    .option('--timeout <ms>', 'Discovery timeout in milliseconds', '1500')
    .option('--json', 'Print discovered hosts as JSON')
    .action(async (opts: { timeout?: string; json?: boolean }) => {
      const timeoutMs = Number.parseInt(opts.timeout ?? '1500', 10);
      const hosts = await browseLanCairnHosts({
        timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 1500,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ hosts }, null, 2)}\n`);
        return;
      }
      if (hosts.length === 0) {
        process.stdout.write('No Cairn hosts found on the local network.\n');
        return;
      }
      for (const host of hosts) {
        const ver = host.version ? ` v${host.version}` : '';
        process.stdout.write(`${host.hostName}  ${host.url}${ver}  (${host.instanceId})\n`);
      }
    });

  program
    .command('desktop-host', { hidden: true })
    .description('Start the authenticated loopback desktop host control service for native clients')
    .option('--no-boot', 'Do not auto-boot the active host on startup')
    .option('--local', "Run this computer's own server and runner, whichever host is active")
    .action(async (opts: { boot?: boolean; local?: boolean }) => {
      const handle = await startDesktopHostServer({
        autoBoot: opts.boot !== false,
        localOnly: opts.local === true,
      });
      process.stdout.write(
        `${JSON.stringify({ event: 'ready', url: handle.url, port: handle.port, token: handle.token })}\n`,
      );
      const shutdown = async () => {
        await handle.close();
        process.exit(0);
      };
      process.once('SIGINT', () => void shutdown());
      process.once('SIGTERM', () => void shutdown());
      const parentPid = parentPidFromEnv(process.env);
      if (parentPid !== null) {
        watchParentProcess({ pid: parentPid, onDead: () => void shutdown() });
      }
    });

  return program;
}

function shouldLaunchSelfUpdateBootstrap(argv: readonly string[]): boolean {
  if (process.env.CAIRN_SELF_UPDATE_CHILD === '1') return false;
  const userArgs = argv.slice(2);
  const sub = userArgs[0];
  if (sub !== 'start') return false;
  return userArgs.includes('-f') || userArgs.includes('--foreground');
}

export { assertNoTokenInArgv };

async function runBootstrapSupervisor(argv: readonly string[]): Promise<number> {
  const attemptId = process.env[BOOTSTRAP_ENV.attempt] ?? '';
  const baseEntryPath = process.env[BOOTSTRAP_ENV.baseEntry] ?? '';
  const baseVersion = process.env[BOOTSTRAP_ENV.baseVersion] ?? '';
  const config = loadDaemonConfig({});
  let confirmed = false;
  try {
    return await runSelfUpdateBootstrap({
      cairnHome: config.home,
      baseEntryPath,
      baseReleaseVersion: baseVersion === '' ? null : baseVersion,
      argv,
      env: process.env,
      supervisor: {
        id: process.env[BOOTSTRAP_ENV.id] ?? 'base',
        confirm: () => {
          if (confirmed || attemptId === '') return;
          confirmed = true;
          writeBootstrapConfirmation(config.home, attemptId);
        },
      },
    });
  } catch (error) {
    process.stderr.write(`bootstrap supervisor failed: ${String(error)}\n`);
    return BOOTSTRAP_INTERNAL_ERROR_EXIT_CODE;
  }
}

export async function main(argv: string[] = process.argv): Promise<void> {
  if (argv[2] === '--bootstrap-protocol') {
    process.stdout.write(`${BOOTSTRAP_PROTOCOL}\n`);
    return;
  }
  assertNoTokenInArgv(argv.slice(2));
  migrateLegacyRunnerWrapper();
  if (
    process.env[BOOTSTRAP_ENV.role] === BOOTSTRAP_SUPERVISOR_ROLE &&
    process.env.CAIRN_SELF_UPDATE_CHILD !== '1'
  ) {
    process.exitCode = await runBootstrapSupervisor(argv.slice(2));
    return;
  }
  if (shouldLaunchSelfUpdateBootstrap(argv) && process.argv[1]) {
    await ensureDaemonShellEnv();
    ensureStandardCliPathsInEnv();
    const config = loadDaemonConfig({});
    const install = classifyRunnerInstall({
      cairnHome: config.home,
      scriptPath: process.argv[1],
      env: process.env,
    });
    const state = readSelfUpdateState(config.home);
    if (install.supported || state.activeVersion !== null || state.pending !== null) {
      const baseReleaseVersion = readRunnerReleaseVersion();
      const baseEntryPath = process.argv[1];
      const userArgv = argv.slice(2);
      process.exitCode = await runBootstrapShim({
        cairnHome: config.home,
        baseEntryPath,
        baseReleaseVersion,
        argv: userArgv,
        env: process.env,
        runBuiltin: () =>
          runSelfUpdateBootstrap({
            cairnHome: config.home,
            baseEntryPath,
            baseReleaseVersion,
            argv: userArgv,
            env: process.env,
            supervisor: { id: 'base', confirm: () => {} },
          }),
      });
      return;
    }
  }
  await buildProgram().parseAsync(argv);
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    const entryUrl = pathToFileURL(realpathSync(process.argv[1])).href;
    return process.platform === 'win32'
      ? import.meta.url.toLowerCase() === entryUrl.toLowerCase()
      : import.meta.url === entryUrl;
  } catch {
    return false;
  }
}

if (isMainModule()) void main();

const ENROLL_WAIT_MS = 15_000;

async function printEnrollmentUrl(
  paths: StatePaths,
  serverUrl: string,
  name: string,
): Promise<void> {
  const pending = await pendingEnrollment(
    paths,
    serverUrl,
    ENROLL_WAIT_MS,
    sleep,
    () => Date.now(),
    name,
  );
  if (pending !== null) {
    process.stdout.write(
      `Approve this machine in Cairn: ${pending.url}${machineNameSuffix(name)}\n`,
    );
    if (pending.code !== undefined) {
      process.stdout.write(`Or enter approval code ${pending.code} in Add Runner.\n`);
    }
    return;
  }
  if (loadMachineJson(paths) !== null) return;
  process.stdout.write(
    `Waiting for enrollment link; run \`${BRAND.runnerCommandName} logs\` or \`${BRAND.runnerCommandName} status\` in a few seconds to view the approval link and code.\n`,
  );
}
