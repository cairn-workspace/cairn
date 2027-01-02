import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { createRequire as createTsxRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  type AgentRole,
  assertRoleCapability,
  assertRoleTrustTier,
  createSharedNoActionNeededTool,
  getRoleProfile,
  roleAllowsTrustTier,
  roleHasCapability,
} from '@cairn/oar-runtime';
import { createAcpOarClient, createHomeAcpRuntime } from '@cairn/oar-runtime/acp';
import { isOarSessionCloseRejection } from '@cairn/oar-runtime/record-pump';
import {
  ASK_USER_CARD_MAX_ATTACHMENTS,
  ASK_USER_TOOL_INPUT_SCHEMA,
  askUserAttachmentIdsSchema,
  askUserFilesSchema,
  askUserQuestionSchema,
  BRAND,
  CAIRN_WORKER_MCP_SERVER_NAME,
  filterToolsForMcpTier,
  looseQuestionFilesRefusal,
  MACHINE_API_ROUTES,
  OAR_WORKER_ASK_PARKED_REASON,
  READ_ATTACHMENT_TOOL_INPUT_SCHEMA,
  TOOL_NAMES,
  WATCH_TOOL_INPUT_SCHEMA,
  WEB_FETCH_TOOL_INPUT_SCHEMA,
  WEB_SEARCH_TOOL_INPUT_SCHEMA,
} from '@cairn/shared';
import { workerBrowserScopeKey } from '@cairn/shared/agent-browser-session';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import { readDeviceKey } from '@cairn/shared/runner-credential';
import { prepareFileAttachment } from '../machine/attach-file.js';
import {
  abortableSleep,
  isTransientMachineFetchError,
  TRANSIENT_MACHINE_HTTP_STATUSES,
} from '../machine/client.js';
import type { DaemonConfig } from '../machine/config.js';
import { type RunnerAccess, startRunnerAccess } from '../machine/credential.js';
import { loadMachineJson, type StatePaths } from '../machine/state.js';
import type { MachineToolService } from '../machine/tools/service.js';
import { withRunnerProgram } from '../sync/mcp-programs.js';
import { createWorkerHistoryHostTools } from './cli-worker-history-tools.js';
import { productionOarLifecycleOptions } from './oar/lifecycle-store.js';
import type { HostToolDefinition } from './oar/mcp.js';
import type { RunnerAccountsManager } from './oar/runner-accounts.js';
import {
  createOarRuntimeClientFor,
  type OarWorkerAdapterOptions,
  type OarWorkerHostToolsBridgeOptions,
  runOarWorkerSession,
} from './oar/worker-adapter.js';
import { createRuntimeEnvResolver, type FetchOarWorkerCredential } from './oar-runtime-env.js';

export interface OarWorkerRuntimeOptions {
  readonly home: string;
  readonly runnerCommand: string;
  readonly runnerArgs?: readonly string[];
  readonly tools?: readonly HostToolDefinition[];
  readonly createTools?: OarWorkerHostToolsBridgeOptions['createTools'];
  readonly fetchCredential?: FetchOarWorkerCredential;
  readonly resolveRuntimeEnv?: OarWorkerAdapterOptions['resolveRuntimeEnv'];
  readonly accounts?: RunnerAccountsManager;
  readonly acpRuntime?: Parameters<typeof createAcpOarClient>[0];
}

export interface OarWorkerRuntimeWiring {
  readonly runSession: typeof runOarWorkerSession;
  readonly adapter: Omit<OarWorkerAdapterOptions, 'append' | 'reportStatus'>;
}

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
        serverName: CAIRN_WORKER_MCP_SERVER_NAME,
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

export function nodeCliArgv(cliPath: string, rest: readonly string[]): string[] {
  const resolvedCli = resolve(cliPath);
  return resolvedCli.endsWith('.ts')
    ? [...resolveTsxLoaderArgs(resolvedCli), resolvedCli, ...rest]
    : [resolvedCli, ...rest];
}

export function resolveDaemonMcpBridgeScript(cliPath = process.argv[1]): string | undefined {
  if (cliPath === undefined || cliPath === '') return undefined;
  const resolvedCli = resolve(cliPath);
  const sibling = join(dirname(resolvedCli), 'cairn-oar-mcp-bridge.mjs');
  if (existsSync(sibling)) return sibling;
  if (resolvedCli.endsWith('.ts')) {
    const workspaceBin = resolve(
      dirname(resolvedCli),
      '../../../packages/oar-runtime/bin/cairn-oar-mcp-bridge.mjs',
    );
    if (existsSync(workspaceBin)) return workspaceBin;
  }
  return undefined;
}

export function hostToolsRunnerCommand(): { command: string; args: readonly string[] } {
  const cliPath = process.argv[1];
  const bridgeScript = resolveDaemonMcpBridgeScript(cliPath);
  if (bridgeScript !== undefined) {
    return { command: nodeExecPath(), args: [bridgeScript, 'mcp-bridge'] };
  }
  if (cliPath !== undefined && cliPath !== '') {
    return { command: nodeExecPath(), args: nodeCliArgv(cliPath, ['mcp-bridge']) };
  }
  return { command: BRAND.runnerCommandName, args: ['mcp-bridge'] };
}

export function appDirectory(worktree: string, dir: unknown): string {
  const root = realpathSync(worktree);
  if (dir === undefined) return root;
  if (typeof dir !== 'string') throw new Error('offer_app dir must be a string');
  const target = realpathSync(resolve(root, dir));
  const inside = relative(root, target);
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error('offer_app dir is outside the task worktree');
  }
  return target;
}

interface WorkerToolTransport {
  post<T>(path: string, body: unknown): Promise<T>;
}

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

export function workerToolTransport(
  config: DaemonConfig,
  paths: StatePaths,
  fetchBase: typeof fetch = fetch,
): WorkerToolTransport {
  let access: RunnerAccess | undefined;
  let accessMachineId: string | undefined;
  let starting: Promise<{ token: string; fetchImpl: typeof fetch }> | undefined;
  return {
    async post<T>(path: string, body: unknown): Promise<T> {
      const machine = loadMachineJson(paths);
      if (machine === null) throw new Error('the runner is not enrolled; host tools cannot post');
      if (access !== undefined && accessMachineId !== machine.machineId) {
        access.stop();
        access = undefined;
        accessMachineId = undefined;
      }
      let token = machine.token ?? '';
      let fetchImpl: typeof fetch = fetchBase;
      if (access !== undefined) {
        token = access.bearerHint();
        fetchImpl = access.fetch(fetchBase);
      } else if (readDeviceKey(paths.home) !== undefined) {
        starting ??= startRunnerAccess({
          home: paths.home,
          origin: config.serverUrl,
          machineId: machine.machineId,
          pairingToken: machine.token,
          fetchImpl: fetchBase,
        })
          .then((started) => {
            if (started.kind === 'device-key') {
              access = started.access;
              accessMachineId = machine.machineId;
              return {
                token: started.access.bearerHint(),
                fetchImpl: started.access.fetch(fetchBase),
              };
            }
            return { token: started.token, fetchImpl: fetchBase };
          })
          .finally(() => {
            starting = undefined;
          });
        const resolved = await starting;
        token = resolved.token;
        fetchImpl = resolved.fetchImpl;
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

const SERVER_AWAY_RETRY_BASE_MS = 250;
const SERVER_AWAY_RETRY_CAP_MS = 5_000;

/**
 * A worker that starts while the server restarts waits for it, as a running one does with its
 * events: its failure could not be reported before the server is back either. An answer from the
 * server, a refusal included, ends the wait, and so does the runner's own shutdown.
 */
export function waitForServer<I, O>(
  call: (input: I) => Promise<O>,
  signal: AbortSignal,
): (input: I) => Promise<O> {
  return async (input) => {
    for (let delayMs = SERVER_AWAY_RETRY_BASE_MS; ; ) {
      try {
        return await call(input);
      } catch (error) {
        const away =
          error instanceof HostToolRejectedError
            ? TRANSIENT_MACHINE_HTTP_STATUSES.includes(error.status)
            : isTransientMachineFetchError(error);
        if (!away || signal.aborted) throw error;
        await abortableSleep(delayMs, signal);
        if (signal.aborted) throw error;
        delayMs = Math.min(delayMs * 2, SERVER_AWAY_RETRY_CAP_MS);
      }
    }
  };
}

export interface WorkerConnectorToolDescriptor {
  name: string;
  description?: string;
  inputSchema: Readonly<Record<string, unknown>>;
  annotations?: Record<string, unknown>;
}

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
    role?: AgentRole;
    depth?: number;
    readOnly?: boolean;
    connectorTools?: readonly WorkerConnectorToolDescriptor[];
  },
): readonly HostToolDefinition[] {
  const role: AgentRole = options?.role ?? 'worker';
  const roleProfile = getRoleProfile(
    role,
    options?.depth !== undefined || options?.readOnly !== undefined
      ? {
          ...(options.depth !== undefined ? { depth: options.depth } : {}),
          ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
        }
      : undefined,
  );
  if (!roleProfile.supportsHostTools) {
    return [];
  }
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
        'Ask the owner structured questions; delivered as a compact Needs You card and keeps the task waiting for the owner instead of closing as finished. Use this whenever a prototype, options comparison, or plan awaits the owner’s pick or approval. Pass worktree file/HTML paths directly in questions[i].files (for per-question inline preview) or top-level files instead of a separate attach_file call; keep standalone attach_file for deliverables/proofs without an ask_user card. Keep question text concise plain/inline prose only—never embed ![...](attachment:...) tokens inside ask_user.',
      inputSchema: ASK_USER_TOOL_INPUT_SCHEMA,
      invoke: async (args) => {
        assertRoleCapability(role, 'ask_owner');
        const baseRequestId = requestIdOf(args);
        const questions = askUserQuestionSchema.array().min(1).max(4).parse(args.questions);
        const topAttachmentIds =
          args.attachmentIds === undefined
            ? []
            : askUserAttachmentIdsSchema.parse(args.attachmentIds);
        const topFiles = args.files === undefined ? [] : askUserFilesSchema.parse(args.files);
        const refusal = looseQuestionFilesRefusal(
          questions.length,
          topFiles.length + topAttachmentIds.length,
        );
        if (refusal !== null) throw new Error(refusal);
        const uniqueFilePaths: string[] = [];
        const seenPaths = new Set<string>();
        const registerPath = (rawPath: string) => {
          const trimmed = rawPath.trim();
          if (!trimmed || seenPaths.has(trimmed)) return;
          seenPaths.add(trimmed);
          uniqueFilePaths.push(trimmed);
        };
        for (const filePath of topFiles) registerPath(filePath);
        for (const q of questions) {
          for (const filePath of q.files ?? []) registerPath(filePath);
        }
        if (uniqueFilePaths.length > ASK_USER_CARD_MAX_ATTACHMENTS) {
          throw new Error(
            `ask_user accepts at most ${ASK_USER_CARD_MAX_ATTACHMENTS} unique files per card`,
          );
        }
        const uploadedIdByPath = new Map<string, string>();
        if (uniqueFilePaths.length > 0) {
          assertRoleCapability(role, 'write_workspace');
          for (const [i, filePath] of uniqueFilePaths.entries()) {
            const prepared = prepareFileAttachment(worker.cwd, { path: filePath });
            const uploaded = await transport.post<{
              id: string;
              key: string;
              token: string;
              sha256: string;
            }>(MACHINE_API_ROUTES.oarAttachments, {
              ...prepared,
              requestId: `${baseRequestId}:file:${i}`,
              ...sessionBinding(),
            });
            uploadedIdByPath.set(filePath, uploaded.id);
          }
        }
        const dedupeCap = (ids: readonly string[]): string[] => {
          const out: string[] = [];
          const seen = new Set<string>();
          for (const id of ids) {
            if (!id || seen.has(id)) continue;
            seen.add(id);
            out.push(id);
            if (out.length >= ASK_USER_CARD_MAX_ATTACHMENTS) break;
          }
          return out;
        };
        const resolvedTopIds = dedupeCap([
          ...topAttachmentIds,
          ...topFiles
            .map((filePath) => uploadedIdByPath.get(filePath.trim()))
            .filter((id): id is string => id !== undefined),
        ]);
        const wireQuestions = questions.map((q) => {
          const { files: qFiles, attachmentIds: qIds, ...rest } = q;
          const resolvedQuestionIds = dedupeCap([
            ...(qIds ?? []),
            ...(qFiles ?? [])
              .map((filePath) => uploadedIdByPath.get(filePath.trim()))
              .filter((id): id is string => id !== undefined),
          ]);
          return {
            ...rest,
            ...(resolvedQuestionIds.length > 0 ? { attachmentIds: resolvedQuestionIds } : {}),
          };
        });
        const result = await transport.post<{
          answer?: string;
          cancelled?: boolean;
          parked?: boolean;
          reason?: string;
        }>(MACHINE_API_ROUTES.oarQuestions, {
          ...sessionBinding(),
          requestId: baseRequestId,
          questions: wireQuestions,
          ...(resolvedTopIds.length > 0 ? { attachmentIds: resolvedTopIds } : {}),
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
        assertRoleCapability(role, 'ask_owner');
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
    createSharedNoActionNeededTool(
      {
        record: ({ reason, evidence }) => {
          const cleaned = (evidence ?? []).map((item) => item.trim()).filter((item) => item !== '');
          return {
            recorded: true,
            duplicate: false,
            kind: 'no_action',
            reason,
            verificationState: cleaned.length > 0 ? 'evidence_attached' : 'reported',
          };
        },
      },
      { audience: 'the owner' },
    ),
    {
      name: 'web_search',
      alwaysLoad: true,
      annotations: { readOnlyHint: true },
      description:
        'Search the live web using Cairn built-in multi-engine search with automatic fallback across configured search providers (no MCP server required).',
      inputSchema: WEB_SEARCH_TOOL_INPUT_SCHEMA,
      invoke: async (args) => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) throw new Error('web_search requires a non-empty query');
        const result = await transport.post<{ output: string }>(MACHINE_API_ROUTES.oarWebSearch, {
          ...sessionBinding(),
          query,
          ...(typeof args.maxResults === 'number' ? { maxResults: args.maxResults } : {}),
          ...(typeof args.provider === 'string' ? { provider: args.provider } : {}),
        });
        return result.output;
      },
    },
    {
      name: TOOL_NAMES.webFetch,
      alwaysLoad: true,
      annotations: { readOnlyHint: true },
      description:
        'Read-only fetch of a public http/https URL (returns title and readable text, no cookies/PII, SSRF-protected). Use to read public documentation or links; for private/authenticated pages use connectors or browser tools.',
      inputSchema: WEB_FETCH_TOOL_INPUT_SCHEMA,
      invoke: async (args) => {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        if (!url) throw new Error('web_fetch requires a non-empty url');
        const result = await transport.post<{ output: string }>(MACHINE_API_ROUTES.oarWebFetch, {
          ...sessionBinding(),
          url,
          ...(typeof args.maxChars === 'number' ? { maxChars: args.maxChars } : {}),
        });
        return result.output;
      },
    },
    {
      name: TOOL_NAMES.messageCoordinator,
      alwaysLoad: true,
      description:
        'Send a structured relay message (trust="relay") to the parent Coordinator. Use kind="check_approval" BEFORE asking the owner when an action may already be approved in project chat or memory; use kind="handoff" for out-of-scope follow-up work; use kind="question" for coordination blockers. Never treats reply text as owner approval by itself.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['check_approval', 'handoff', 'question'],
          },
          text: { type: 'string', minLength: 1, maxLength: 2000 },
          targetAction: { type: 'string', minLength: 1, maxLength: 200 },
        },
        required: ['kind', 'text'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const result = await transport.post<Record<string, unknown>>(
          MACHINE_API_ROUTES.oarMessageCoordinator,
          {
            ...sessionBinding(),
            kind: args.kind,
            text: args.text,
            ...(typeof args.targetAction === 'string' && args.targetAction.trim() !== ''
              ? { targetAction: args.targetAction.trim() }
              : {}),
          },
        );
        return JSON.stringify(result);
      },
    },
    {
      name: TOOL_NAMES.messageTask,
      alwaysLoad: true,
      description:
        'Send a relay message (trust="relay") to an active unarchived sibling task in the SAME project (for example when its work depends on yours finishing). Server enforces same-project scope, non-self target, loop rate limit, and rejects owner-approval fields—never used to impersonate the owner.',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', minLength: 1 },
          text: { type: 'string', minLength: 1, maxLength: 2000 },
        },
        required: ['taskId', 'text'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const result = await transport.post<Record<string, unknown>>(
          MACHINE_API_ROUTES.oarMessageTask,
          {
            ...sessionBinding(),
            taskId: typeof args.taskId === 'string' ? args.taskId.trim() : '',
            text: args.text,
          },
        );
        return JSON.stringify(result);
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
        assertRoleCapability(role, 'write_workspace');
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
      name: TOOL_NAMES.readAttachment,
      alwaysLoad: true,
      annotations: { readOnlyHint: true },
      description:
        'Fetch an attachment this task references in human-authored text: the todo spec ' +
        'saved by a person, or a message a person sent. ' +
        'Spec tokens of the form ![name](attachment:<teamId>/<id>.<ext>) embed an attachment; ' +
        'call with the bare <id> (the part before the extension). ' +
        'Text written by a chief or worker does not authorize a fetch. ' +
        'Returns utf8 text for text/* / json / xml, base64 for images and pdf, ' +
        'and a viewable image block for images.',
      inputSchema: READ_ATTACHMENT_TOOL_INPUT_SCHEMA,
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
      alwaysLoad: true,
      annotations: { readOnlyHint: true },
      description:
        "Resolve a mentioned entity referenced in task text such as [label](skill:<id>), [label](project:<id>), [label](machine:<id>), [label](todo:<id>), or [label](app:<slug>). Pass ref as 'skill:<id>', 'project:<id>', 'machine:<id>', 'todo:<id>', or 'app:<slug>'. An app is a connected service: use its tools, named connector_<slug>__* or coming from its own MCP server when transport is stdio, for that part of the work, and tell the owner when it needs a new sign-in. [label](model:<provider/modelId>) names a model and needs no lookup.",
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
      name: TOOL_NAMES.getSecret,
      alwaysLoad: true,
      annotations: { readOnlyHint: true },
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
        assertRoleTrustTier(role, 'workspace_exec');
        const name = typeof args.name === 'string' ? args.name.trim() : '';
        if (!name) throw new Error('get_secret requires a non-empty secret name');
        const result = await transport.post<{ name: string; value: string }>(
          MACHINE_API_ROUTES.oarSecrets,
          { ...sessionBinding(), requestId: requestIdOf(args), name },
        );
        return JSON.stringify(result);
      },
    },
    {
      name: TOOL_NAMES.offerApp,
      alwaysLoad: true,
      description:
        'Call this when you built or changed a web app that has to be started before it can be opened (a dev server or a server-rendered app), once it works. The owner gets a card with a button to try it, labelled in their language, right below the reply that reports your work; Cairn then starts the app itself from this worktree and shows it. `command` runs in a shell in `dir` (default: the worktree), must keep running, and must serve HTTP on $PORT, which Cairn sets, e.g. `pnpm dev --port $PORT`. `setup` installs what is missing and may be left out. Call it again after you fix a failed start, change how the app starts, or change something a running app shows only after a restart. Do not call it for a single HTML file; attach that with attach_file.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 60 },
          command: { type: 'string', minLength: 1, maxLength: 2000 },
          setup: { type: 'string', minLength: 1, maxLength: 2000 },
          dir: { type: 'string', minLength: 1 },
        },
        required: ['name', 'command'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        assertRoleCapability(role, 'write_workspace');
        const result = await transport.post<Record<string, unknown>>(MACHINE_API_ROUTES.oarApp, {
          ...sessionBinding(),
          app: {
            name: args.name,
            command: args.command,
            ...(args.setup !== undefined ? { setup: args.setup } : {}),
            cwd: appDirectory(worker.cwd, args.dir),
          },
        });
        return JSON.stringify(result);
      },
    },
    {
      name: TOOL_NAMES.watch,
      alwaysLoad: true,
      description:
        'Create or cancel a one-shot wake watch for this task: timer (delaySeconds/runAt), GitHub PR event (prNumber, including checks_passed/check_failed/merged/comment/review), inbound webhook callback URL, or bounded daemon-side script condition probe (kind="script", keeping noisy stdout/stderr/errors out of context until matched). Use action="create" with kind="timer"|"pr"|"webhook"|"script", or action="cancel" with watchId. After opening a PR, attach Cairn kind="pr" (automatically polls GitHub as fallback even without webhooks) instead of sleep loops or harness-native schedule. For repeated timer checks, use exponential backoff and stop + report to the owner after repeated unchanged checks.',
      inputSchema: WATCH_TOOL_INPUT_SCHEMA,
      invoke: async (args) => {
        const action = typeof args.action === 'string' ? args.action : '';
        if (action === 'cancel') {
          const result = await transport.post<Record<string, unknown>>(
            MACHINE_API_ROUTES.oarWatch,
            {
              ...sessionBinding(),
              requestId: requestIdOf(args),
              action: 'cancel',
              watchId: typeof args.watchId === 'string' ? args.watchId.trim() : '',
            },
          );
          return JSON.stringify(result);
        }
        const kind = typeof args.kind === 'string' ? args.kind : '';
        const payload: Record<string, unknown> = {
          ...sessionBinding(),
          requestId: requestIdOf(args),
          action,
          kind,
          ...(typeof args.note === 'string' && args.note.trim() !== ''
            ? { note: args.note.trim() }
            : {}),
        };
        if (kind === 'timer') {
          if (args.runAt !== undefined) payload.runAt = args.runAt;
          if (typeof args.delaySeconds === 'number') payload.delaySeconds = args.delaySeconds;
        } else if (kind === 'pr') {
          payload.prNumber = args.prNumber;
          if (typeof args.repo === 'string' && args.repo.trim() !== '') {
            payload.repo = args.repo.trim();
          }
          if (Array.isArray(args.events)) payload.events = args.events;
          if (typeof args.headSha === 'string' && args.headSha.trim() !== '') {
            payload.headSha = args.headSha.trim();
          }
          if (Array.isArray(args.allowedAuthors)) payload.allowedAuthors = args.allowedAuthors;
          if (Array.isArray(args.selfAuthors)) payload.selfAuthors = args.selfAuthors;
          if (typeof args.maxWakes === 'number') payload.maxWakes = args.maxWakes;
          if (typeof args.debounceMs === 'number') payload.debounceMs = args.debounceMs;
        } else if (kind === 'script') {
          assertRoleTrustTier(role, 'workspace_exec');
          payload.cwd = worker.cwd;
          if (typeof args.command === 'string' && args.command.trim() !== '') {
            payload.command = args.command.trim();
          }
          if (typeof args.intervalSeconds === 'number') {
            payload.intervalSeconds = args.intervalSeconds;
          }
          if (typeof args.probeTimeoutSeconds === 'number') {
            payload.probeTimeoutSeconds = args.probeTimeoutSeconds;
          }
          if (typeof args.timeoutSeconds === 'number') payload.timeoutSeconds = args.timeoutSeconds;
          if (typeof args.expectStdoutRegex === 'string' && args.expectStdoutRegex.length > 0) {
            payload.expectStdoutRegex = args.expectStdoutRegex;
          }
          if (typeof args.maxConsecutiveErrors === 'number') {
            payload.maxConsecutiveErrors = args.maxConsecutiveErrors;
          }
        } else if (kind === 'webhook') {
          if (typeof args.timeoutSeconds === 'number') payload.timeoutSeconds = args.timeoutSeconds;
          if (args.filter !== undefined) payload.filter = args.filter;
        }
        const result = await transport.post<Record<string, unknown>>(
          MACHINE_API_ROUTES.oarWatch,
          payload,
        );
        return JSON.stringify(result);
      },
    },
    ...createWorkerHistoryHostTools(transport, sessionBinding),
  ];
  const ownerTools = new Set(['ask_user', 'request_approval']);
  const workspaceWriteTools = new Set(['attach_file', 'offer_app']);
  const workspaceExecTools = new Set<string>([TOOL_NAMES.getSecret]);
  const permittedCoreTools = coreTools.filter((tool) => {
    if (ownerTools.has(tool.name)) {
      return roleHasCapability(role, 'ask_owner') && roleProfile.permissions.canAskOwner;
    }
    if (workspaceWriteTools.has(tool.name)) {
      return (
        roleHasCapability(role, 'write_workspace') && roleProfile.permissions.canWriteWorkspace
      );
    }
    if (workspaceExecTools.has(tool.name)) {
      return (
        roleAllowsTrustTier(role, 'workspace_exec') &&
        roleProfile.permissions.allowedTrustTiers.includes('workspace_exec')
      );
    }
    return true;
  });
  const canUseWorkspaceExec =
    roleAllowsTrustTier(role, 'workspace_exec') &&
    roleProfile.permissions.allowedTrustTiers.includes('workspace_exec');
  const connectorTools: HostToolDefinition[] = canUseWorkspaceExec
    ? (options?.connectorTools ?? []).map((tool) => ({
        name: tool.name,
        alwaysLoad: false,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        inputSchema: tool.inputSchema,
        ...(tool.annotations !== undefined ? { annotations: tool.annotations as never } : {}),
        invoke: async (args) => {
          assertRoleTrustTier(role, 'workspace_exec');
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
      }))
    : [];
  const machineHostTools =
    machineTools === undefined || !canUseWorkspaceExec
      ? []
      : machineTools.hostTools({
          scopeKey: workerBrowserScopeKey(worker.sessionId),
          signal: new AbortController().signal,
          workspaceDir: worker.cwd,
        });
  return filterToolsForMcpTier('worker', [
    ...permittedCoreTools,
    ...connectorTools,
    ...machineHostTools,
  ]).map(guard);
}
