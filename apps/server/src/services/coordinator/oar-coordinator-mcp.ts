import { fileURLToPath } from 'node:url';
import {
  buildCredentialFreeMcpServers,
  buildHostToolsBridgeMcpServer,
  type HostToolDefinition,
  type HostToolsBridge,
  type McpServer,
  startHostToolsBridge,
} from '@cairn/oar-runtime';
import {
  CAIRN_COORDINATOR_MCP_SERVER_NAME,
  CREATE_PROJECT_TOOL_DEF,
  MEMORY_TOOL_CATALOG,
  TOOL_NAMES,
} from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import { BUNDLED_FORM } from '../../bundle-form.js';
import type { Db } from '../../db/client.js';
import {
  connectorToolDefsForTeam,
  executeConnectorToolCall,
} from '../integrations/connector-broker.js';
import { connectorSlugs } from '../integrations/mcp-servers.js';
import {
  buildAgentSettingsControlPlaneTools,
  FORBIDDEN_COORDINATOR_TOOL_NAMES,
} from './agent-settings-control-plane.js';
import { coordinatorAttachmentTool } from './coordinator-attachment-tool.js';
import { TASK_LIST_MAX_LIMIT, TASK_LIST_SECTIONS } from './coordinator-task-list.js';
import { notifyOwnerTool } from './notify-owner.js';
import { coordinatorCardTools } from './oar-coordinator-card-tools.js';
import {
  createCoordinatorDispatchRuntime,
  DISPATCH_SCOPE_TOOL_PROPERTIES,
  handleDispatchTask,
  handleShipTask,
  handleSteerTask,
  handleStopTask,
} from './oar-coordinator-mcp-dispatch.js';
import {
  buildCoordinatorSkillResources,
  cairnDocsSearchTool,
  coordinatorActionTools,
  createCoordinatorQueryRuntime,
  findThreadTool,
  handleArchiveTodos,
  handleAskUser,
  handleAutomations,
  handleCreateProject,
  handleGetRuntimeInfo,
  handleInspectTask,
  handleListMachines,
  handleListModels,
  handleListTasks,
  handleMemorySearch,
  handleMemoryWrite,
  handleUpdateProject,
  handleUpdateTopModelNote,
  readThreadTool,
  searchHistoryTool,
} from './oar-coordinator-mcp-query.js';
import {
  type AutomationsHandler,
  type AutomationsInput,
  COORDINATOR_ASK_USER_INPUT_SCHEMA,
  type CoordinatorMcpDeps,
  type CoordinatorMcpToolEvent,
  type MemorySearchHandler,
  type MemorySearchInput,
  type MemoryWriteHandler,
  type MemoryWriteInput,
  TODO_ID_PARAM_DESCRIPTION,
} from './oar-coordinator-mcp-validation.js';
import { coordinatorWakeTools } from './oar-coordinator-mcp-wake-tools.js';
import { refuseRestrictedTurnTool, turnForcesOutboundApproval } from './report-turn.js';

export type {
  AutomationsHandler,
  AutomationsInput,
  CoordinatorMcpDeps,
  CoordinatorMcpToolEvent,
  MemorySearchHandler,
  MemorySearchInput,
  MemoryWriteHandler,
  MemoryWriteInput,
};
export { buildCoordinatorSkillResources };

// A release has no workspace packages on disk: build.mjs bundles the bridge next to dist/index.mjs. From source it is the
// package's own bin.
export function resolveCairnOarMcpBridgeScript(): string {
  return fileURLToPath(
    BUNDLED_FORM
      ? new URL('./cairn-oar-mcp-bridge.mjs', import.meta.url)
      : new URL(
          '../../../../../packages/oar-runtime/bin/cairn-oar-mcp-bridge.mjs',
          import.meta.url,
        ),
  );
}

export const COORDINATOR_CORE_TOOL_NAMES = [
  TOOL_NAMES.askUser,
  TOOL_NAMES.requestSecret,
  TOOL_NAMES.requestCode,
  TOOL_NAMES.dispatchTask,
  TOOL_NAMES.steerTask,
  TOOL_NAMES.shipTask,
  TOOL_NAMES.stopTask,
  TOOL_NAMES.inspectTask,
  TOOL_NAMES.listTasks,
  TOOL_NAMES.archiveTodos,
  TOOL_NAMES.listModels,
  TOOL_NAMES.updateTopModelNote,
  TOOL_NAMES.listMachines,
  TOOL_NAMES.getRuntimeInfo,
  TOOL_NAMES.createProject,
  TOOL_NAMES.updateProject,
  TOOL_NAMES.memorySearch,
  TOOL_NAMES.memoryWrite,
  TOOL_NAMES.automations,
  TOOL_NAMES.sendLater,
  TOOL_NAMES.subscribePr,
  TOOL_NAMES.watchUrl,
  TOOL_NAMES.attachment,
] as const;

export function coordinatorToolNames(_db: Db, _teamId: string): string[] {
  return [...COORDINATOR_CORE_TOOL_NAMES];
}

/**
 * Build the Coordinator core MCP tool definitions plus the machine tools reported by runners.
 */
const MERGE_REQUEST_QUOTE_DESCRIPTION =
  'Only when the owner asked in this turn to merge this task once it is done: those words, copied exactly (e.g. "做完直接合并"). The task keeps the request, and ship_task then merges without asking again.';

export function buildCoordinatorMcpTools(deps: CoordinatorMcpDeps): HostToolDefinition[] {
  const dispatchRuntime = createCoordinatorDispatchRuntime(deps);
  const queryRuntime = createCoordinatorQueryRuntime(deps, dispatchRuntime.dispatchDeps);

  const coreTools: HostToolDefinition[] = [
    {
      name: TOOL_NAMES.dispatchTask,
      description:
        'Delegate a repository, coding, prototyping, or verification deliverable asynchronously to a fresh isolated Worker on an online Runner. Bare dispatch (without todoId or sourceTodoId) is only for genuinely independent new deliverables: before dispatching follow-up or related work, call list_tasks (pass includeArchived: true to find archived or older resolved tasks) and reuse it — steer_task on an unarchived task that has a Worker session (running or finished, resumes the same session), dispatch_task with todoId on a never-started task, or dispatch_task with sourceTodoId for a lineage handoff (allowed from archived sources). For parallel independent deliverables give each a distinct title. In a multi-project team when this thread has no project scope and the owner did not name a specific project/repo, ask which project to target via ask_user instead of guessing. Returns immediately once dispatched; end your turn so Cairn can wake you when the Worker completes. An app the owner named with @, `[name](app:<slug>)`, reaches the Worker with the message; for a question that only needs reading, use its `connector_<slug>__*` tools yourself.',
      inputSchema: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description:
              'Short specific task title naming the concrete issue or work (never a generic verb like "排查并修复").',
          },
          briefing: {
            type: 'string',
            description:
              'Optional concise factual clues from chat, memory, or a recent related task not already in the owner’s message—such as known target file paths or confirmed coordinates to skip blind repo search (1–3 short lines max; never pre-diagnose code, never write a step-by-step plan, and never repeat generic coding rules).',
          },
          prompt: {
            type: 'string',
            description:
              'Task goal (ONLY used outside a substantive user chat turn, e.g. automation wake). During a user chat turn, ALWAYS omit prompt — the server forwards the owner’s verbatim message and attachments directly with a quote marker. When continuing, retrying, or splitting an existing task, pass sourceTodoId, supersedesTodoId, or todoId instead of rewriting the original requirement.',
          },
          scopeQuote: {
            type: 'string',
            description:
              'Optional exact substring copied verbatim from the current owner message to scope THIS dispatch to that part only, when one owner message asks for multiple independent deliverables. Server rejects non-verbatim text; not valid on wake/automation turns.',
          },
          projectId: {
            type: 'string',
            description:
              'Optional Project ID or name (e.g. "release-notes", "cairn"). When the user names a project, pass its name or ID directly; `[name](project:<id>)` carries the ID.',
          },
          machineId: {
            type: 'string',
            description:
              'Optional Runner machine ID or name (e.g. "office-linux"). `[name](machine:<id>)` carries the ID. Omit to use the default online Runner.',
          },
          model: {
            type: 'string',
            description:
              'Optional model override (`provider/modelId`) when the owner names a model in chat, Memory, or Project Instructions; call `list_models` first if unsure of the exact model ID, or omit to use the 1st available model in 常用模型. A model the owner named with @, `[name](model:<provider/modelId>)`, always wins; when several are named, dispatch once per model.',
          },
          accountId: {
            type: 'string',
            description:
              'Optional runner account ID to pin this task to (for multi-account isolation under the same provider). Omit to use the runner active account.',
          },
          helperPolicy: {
            type: 'string',
            enum: ['inherit', 'none'],
            description:
              'Optional task-level helper policy: omit (defaults to inherit, Worker inspects the code and decides based on task difficulty) for normal tasks; set to "none" ONLY for obviously trivial 1-step micro-tasks (typo, 1-line copy tweak, simple Q&A/lookup).',
          },
          todoId: {
            type: 'string',
            description:
              'Optional existing unarchived todo ID to start or update in place (including a never-started up_next task; pass todoId when starting a recorded task so its todo row is reused). Reuses that todo instead of creating a duplicate, and automatically inherits its original requirement, prior briefing, owner decisions, attachments, projectId, and pinned machineId/model unless explicitly overridden. Mutually exclusive with sourceTodoId.',
          },
          sourceTodoId: {
            type: 'string',
            description:
              'Optional prior todo ID that this new task hands off from, continues, or splits (works for finished or archived source tasks — use when continuing an archived task or a linked follow-up deliverable that needs lineage inheritance). The server creates a linked new todo and automatically inherits that task’s full original requirement, prior briefing, owner decisions, attachments, and project — never re-type them in briefing. Mutually exclusive with todoId.',
          },
          supersedesTodoId: {
            type: 'string',
            description:
              'Optional prior failed or stopped todo ID that this new dispatch retries, hands off from, and supersedes. The server automatically inherits that task’s full original requirement, prior briefing, owner decisions, attachments, and project — never re-type them in briefing.',
          },
          start: {
            type: 'boolean',
            description:
              'Default true. Pass false only when the owner asks to record the task for later without running it now (e.g. "先记下来，先别开始"): the task is saved under Up next with no Worker. Start it later with dispatch_task and its todoId.',
          },
          ...DISPATCH_SCOPE_TOOL_PROPERTIES,
          mergeRequestQuote: { type: 'string', description: MERGE_REQUEST_QUOTE_DESCRIPTION },
          clientMessageId: { type: 'string' },
        },
        required: [],
        additionalProperties: false,
      },
      invoke: (args) => handleDispatchTask(deps, dispatchRuntime, args),
    },
    {
      name: TOOL_NAMES.steerTask,
      description:
        'Steer an in-flight OAR Worker (mid-run adjustments or added constraints), request pre-landing verification rework on a just-finished task, or continue a task the owner explicitly named (preferred over creating a new todo via dispatch_task whenever the owner adds requirements, corrects direction, or follows up on an existing unarchived task that has a Worker session: running, done, failed, stopped, needs_input, or waiting_merge tasks resume in the same session via followup_resume). Never steer unrelated work into an in-flight task. Do not steer tasks that never started (use dispatch_task with todoId) or archived tasks (find via list_tasks with includeArchived: true, then dispatch_task with sourceTodoId); use bare dispatch_task only for genuinely independent new deliverables.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          todoId: { type: 'string', description: TODO_ID_PARAM_DESCRIPTION },
          text: {
            type: 'string',
            description:
              'Coordinator note or factual clues for the Worker. When the owner sent message(s) in this turn (or via ownerMessageIds), the server forwards the owner’s words verbatim and labels this text separately as the Coordinator’s note. When forwarding owner attachments/screenshots from this conversation, include their `attachment:...` token(s) so the Worker can read them.',
          },
          ownerMessageIds: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional owner message IDs from this conversation whose verbatim words should be forwarded to the Worker alongside your note. Omit during a normal chat turn to forward the current turn’s owner message(s) automatically.',
          },
          mergeRequestQuote: { type: 'string', description: MERGE_REQUEST_QUOTE_DESCRIPTION },
          clientMessageId: { type: 'string' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      invoke: (args) => handleSteerTask(deps, dispatchRuntime, args),
    },
    {
      name: TOOL_NAMES.shipTask,
      description:
        'Merge/ship a finished project task Worker session into its target branch (atomic local merge into baseBranch for local repos, or push/PR for GitHub repos). It merges at once when ownerQuote matches the owner in this turn, or when the merge request recorded on the task still stands; otherwise it shows the owner the merge card.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          ownerQuote: {
            type: 'string',
            description:
              'The owner\'s own words from this turn that ask for this merge, copied exactly (e.g. "合并 #12"). Leave it out when the owner did not ask in this turn.',
          },
        },
        required: ['sessionId'],
        additionalProperties: false,
      },
      invoke: (args) => handleShipTask(deps, dispatchRuntime, args),
    },
    {
      name: TOOL_NAMES.stopTask,
      description:
        'Stop/cancel a running OAR Worker session cleanly. Stop only the specific task requested (never sibling tasks), and if a task is already finished do not re-dispatch it. To close an already-finished task waiting for merge confirmation without merging, call archive_tasks.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          todoId: { type: 'string', description: TODO_ID_PARAM_DESCRIPTION },
          reason: { type: 'string' },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleStopTask(deps, dispatchRuntime, args),
    },
    {
      name: TOOL_NAMES.inspectTask,
      description:
        'Read-only inspection of an OAR Worker status, stream tail, and trace metadata. With a todoId for a task that was never dispatched, it returns the recorded request instead.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          todoId: { type: 'string', description: TODO_ID_PARAM_DESCRIPTION },
          limit: { type: 'number' },
          afterSeq: { type: 'number' },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleInspectTask(deps, queryRuntime, args),
    },
    {
      name: TOOL_NAMES.listTasks,
      description:
        'Read-only list of this team\'s tasks with their todoId, sessionId, link ([title](todo:<id>) for citing the task in replies), status group, computer (online or offline), archived flag and last activity, newest first. Use it to find the task the owner refers to ("that login task"), to review what is failing or waiting, and before dispatching work that may already exist. It also lists the team\'s computers and which are online now, so call it before a machine_* tool or when the owner asks what is running. Without filters it returns non-archived open tasks plus non-archived tasks resolved in the last 24 hours (items have archived: false). Pass includeArchived: true to include archived tasks (returned with archived: true) and lift the 24h resolved cutoff, or pass a non-empty query to search older non-archived resolved tasks. It returns no logs: call inspect_task with the todoId or sessionId for details.',
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'array',
            items: { type: 'string', enum: [...TASK_LIST_SECTIONS] },
            description:
              'Status groups to include: working (queued or running), needs_input (waiting for the owner), failed, up_next (recorded, not started), resolved (done, stopped or closed).',
          },
          query: {
            type: 'string',
            description:
              'Words from the task title or request, in any language. A non-empty query searches matching non-archived resolved tasks of any age, not only the last 24 hours.',
          },
          sinceHours: {
            type: 'number',
            description: 'Only tasks with activity in the last N hours.',
          },
          projectId: { type: 'string' },
          limit: {
            type: 'number',
            description: `Maximum tasks to return (default 10, at most ${TASK_LIST_MAX_LIMIT}).`,
          },
          cursor: {
            type: 'string',
            description: 'The nextCursor value from the previous call, to read the next page.',
          },
          includeArchived: {
            type: 'boolean',
            description:
              'Default false. Set true to include archived tasks (each with archived: true) and include resolved tasks older than 24h — use this to find an archived task before handing off with dispatch_task({ sourceTodoId }).',
          },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleListTasks(deps, args),
    },
    {
      name: TOOL_NAMES.archiveTodos,
      description:
        'Archive todos: stop their active OAR worker sessions, pause their schedules, and move them out of active task lists. With `restore: true`, bring archived todos back instead.',
      inputSchema: {
        type: 'object',
        properties: {
          todoIds: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 50,
          },
          supersededBy: { type: 'string' },
          close: {
            type: 'boolean',
            description: 'Also transition the task phase to closed while archiving.',
          },
          restore: {
            type: 'boolean',
            description: 'Bring the archived todos back into the active task lists.',
          },
        },
        required: ['todoIds'],
        additionalProperties: false,
      },
      invoke: (args) => handleArchiveTodos(deps, queryRuntime, args),
    },
    {
      name: TOOL_NAMES.listModels,
      description:
        'Read-only live model catalog across all configured providers, online runners, and OAR harnesses. Call this before passing a custom `model` to `dispatch_task` to get exact valid `provider/modelId` strings instead of guessing.',
      inputSchema: {
        type: 'object',
        properties: {
          provider: {
            type: 'string',
            description:
              'Optional provider or runtime filter (e.g. "devin", "claude-code", "codex", "codebuddy", "antigravity").',
          },
          machineId: {
            type: 'string',
            description: 'Optional runner machine ID or name to filter machine-local catalogs.',
          },
          runnableOnly: {
            type: 'boolean',
            description: 'If true, only include sources currently runnable on an online runner.',
          },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleListModels(deps, args),
    },
    {
      name: TOOL_NAMES.updateTopModelNote,
      description:
        'Update ONLY the concise roleNote of an existing favorite model in Team Top Models. Cannot add, remove, or reorder favorites, and never overwrites a manually edited roleNote.',
      inputSchema: {
        type: 'object',
        properties: {
          model: {
            type: 'string',
            description: 'Existing favorite model reference as "provider/modelId".',
          },
          provider: {
            type: 'string',
            description: 'Optional provider ID when not passing model as "provider/modelId".',
          },
          modelId: {
            type: 'string',
            description: 'Optional model ID when not passing model as "provider/modelId".',
          },
          roleNote: {
            type: 'string',
            description: 'Concise note describing when to pick this favorite model.',
          },
        },
        required: ['roleNote'],
        additionalProperties: false,
      },
      invoke: (args) => handleUpdateTopModelNote(deps, args),
    },
    {
      name: TOOL_NAMES.listMachines,
      description:
        'Read-only live health and routing metadata across enrolled execution machines (online status, auto-dispatch toggle, available memory/disk, cached projects, role notes, and tags).',
      inputSchema: {
        type: 'object',
        properties: {
          onlineOnly: {
            type: 'boolean',
            description: 'If true, only include online execution machines.',
          },
          tag: {
            type: 'string',
            description: 'Optional case-insensitive machine tag filter (e.g. "macos", "gpu").',
          },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleListMachines(deps, args),
    },
    {
      name: TOOL_NAMES.getRuntimeInfo,
      description:
        'Read-only sanitized runtime identity for the active Coordinator harness (harness, vendor, execution machine, and active account label without secrets or tokens).',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      invoke: () => handleGetRuntimeInfo(deps),
    },
    {
      name: TOOL_NAMES.createProject,
      description: CREATE_PROJECT_TOOL_DEF.description,
      inputSchema: CREATE_PROJECT_TOOL_DEF.parameters,
      invoke: (args) => handleCreateProject(deps, args),
    },
    {
      name: TOOL_NAMES.updateProject,
      description:
        'Update regular project settings (name, description, instructions, shipInstruction, baseBranch, maxConcurrent, group, icon, color). Restricted or high-risk settings (repoKind, githubRepo, localPath, localMachineId, repositories, landingMode, evidenceStore, modelOverrides) are refused and return a direct link button to Project Settings.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: {
            type: 'string',
            description:
              'Optional project ID or exact name; defaults to the current conversation project.',
          },
          name: { type: 'string' },
          description: { type: ['string', 'null'] },
          instructions: { type: ['string', 'null'] },
          shipInstruction: { type: ['string', 'null'] },
          baseBranch: { type: ['string', 'null'] },
          maxConcurrent: { type: ['number', 'null'] },
          group: { type: ['string', 'null'] },
          icon: { type: ['string', 'null'] },
          color: { type: ['string', 'null'] },
          repoKind: { type: 'string' },
          githubRepo: { type: 'string' },
          localPath: { type: 'string' },
          localMachineId: { type: ['string', 'null'] },
          repositories: { type: 'array' },
          landingMode: { type: 'string' },
          evidenceStore: { type: 'object' },
          modelOverrides: { type: 'object' },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleUpdateProject(deps, args),
    },
    {
      name: MEMORY_TOOL_CATALOG.memorySearch.name,
      description: MEMORY_TOOL_CATALOG.memorySearch.description,
      inputSchema: MEMORY_TOOL_CATALOG.memorySearch.inputSchema,
      invoke: (args) => handleMemorySearch(deps, queryRuntime, args),
    },
    {
      name: MEMORY_TOOL_CATALOG.memoryWrite.name,
      description: MEMORY_TOOL_CATALOG.memoryWrite.description,
      inputSchema: MEMORY_TOOL_CATALOG.memoryWrite.inputSchema,
      invoke: (args) => handleMemoryWrite(deps, queryRuntime, args),
    },
    {
      name: TOOL_NAMES.automations,
      description:
        'List, create, update, pause, resume, or delete team schedules and automations (cron, one-time runAt, or event triggers).',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'create', 'update', 'pause', 'resume', 'delete'],
          },
          id: { type: 'string' },
          name: { type: 'string' },
          cron: { type: 'string' },
          prompt: { type: 'string' },
          topic: { type: 'string' },
          runAt: { type: 'number' },
          precheck: { type: 'string' },
          enabled: { type: 'boolean' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      invoke: (args) => handleAutomations(deps, queryRuntime, args),
    },
    coordinatorAttachmentTool(deps),
    {
      name: TOOL_NAMES.askUser,
      description:
        'Ask the owner structured questions; rendered as a Needs You card above the composer. Keep question text concise plain/inline prose only—never embed ![...](attachment:...) tokens, images, or HTML prototypes inside ask_user (delegate HTML prototypes to a worker via dispatch_task so Cairn renders them inline above the card). To ask whether a finished task may be merged, pass its workerSessionId as mergeSessionId with one question and empty options: Cairn writes the options, shows the exact version, and starts the merge itself when the owner confirms, so never call ship_task after that answer.',
      inputSchema: COORDINATOR_ASK_USER_INPUT_SCHEMA,
      invoke: (args) => handleAskUser(deps, queryRuntime, args),
    },
    ...coordinatorCardTools(deps),
  ];

  const connectorTools: HostToolDefinition[] = [];
  if (deps.connectorBroker !== undefined) {
    const broker = deps.connectorBroker;
    const connectorDefs = connectorToolDefsForTeam(deps.db, deps.teamId, { readOnlyOnly: true });
    for (const def of connectorDefs) {
      const rawParams = def.parameters;
      const inputSchema = (
        rawParams !== null &&
        rawParams !== undefined &&
        typeof rawParams === 'object' &&
        !Array.isArray(rawParams)
          ? rawParams
          : { type: 'object', properties: {} }
      ) as HostToolDefinition['inputSchema'];
      connectorTools.push({
        name: def.name,
        description: def.description,
        inputSchema,
        alwaysLoad: false,
        invoke: (args) => {
          const prompt = deps.turnPrompt?.() ?? null;
          const untrustedTurn = prompt !== null && turnForcesOutboundApproval(deps.db, prompt);
          return executeConnectorToolCall(
            broker.deps,
            {
              teamId: deps.teamId,
              threadId: deps.threadId ?? deps.sessionId,
              scopeProjectId: deps.projectId ?? null,
              untrustedTurn,
              mcpGrant: broker.mcpGrant ?? connectorSlugs(deps.db, deps.teamId),
              ...(broker.assertTurnClaim !== undefined
                ? { assertTurnClaim: broker.assertTurnClaim }
                : {}),
            },
            def.name,
            args,
          );
        },
      });
    }
  }

  const guardTool = (tool: HostToolDefinition): HostToolDefinition => ({
    ...tool,
    invoke: async (args) => {
      const prompt = deps.turnPrompt?.() ?? null;
      if (prompt !== null) {
        refuseRestrictedTurnTool(deps.db, prompt, tool.name, args);
      }
      const onMcpToolCall = deps.onMcpToolCall;
      if (onMcpToolCall === undefined) {
        return tool.invoke(args);
      }
      try {
        const result = await tool.invoke(args);
        onMcpToolCall({ name: tool.name, arguments: args, result, isError: false });
        return result;
      } catch (err) {
        onMcpToolCall({
          name: tool.name,
          arguments: args,
          result: err instanceof Error ? err.message : String(err),
          isError: true,
        });
        throw err;
      }
    },
  });

  const builtInTools = [
    ...coreTools,
    ...coordinatorActionTools(deps),
    ...coordinatorWakeTools(deps),
    searchHistoryTool(deps),
    cairnDocsSearchTool(),
    findThreadTool(deps),
    readThreadTool(deps),
    notifyOwnerTool(deps),
    ...buildAgentSettingsControlPlaneTools(deps),
  ].map((tool) => ({ ...tool, alwaysLoad: true }));
  return [...builtInTools, ...connectorTools]
    .filter((tool) => !FORBIDDEN_COORDINATOR_TOOL_NAMES.has(tool.name))
    .map((tool) =>
      tool.name === 'dispatch_task'
        ? {
            ...tool,
            invoke: (args: Record<string, unknown>) =>
              dispatchRuntime.dispatchOncePerTurn(args, () => tool.invoke(args)),
          }
        : tool,
    )
    .map(guardTool);
}

export interface CoordinatorMcpMount {
  readonly bridge: HostToolsBridge;
  readonly mcpServers: McpServer[];
  readonly tools: readonly HostToolDefinition[];
  refreshTools(): Promise<readonly HostToolDefinition[]>;
  close(): Promise<void>;
}

/**
 * Start the `0600` Unix socket HostTools bridge via `@cairn/oar-runtime` and build
 * the credential-free `cairn-oar-mcp-bridge` MCP server list for the Coordinator session.
 */
export async function mountCoordinatorMcpServers(
  deps: CoordinatorMcpDeps & {
    readonly socketDirectory: string;
    readonly serverName?: string;
    readonly runnerCommand?: string;
    readonly runnerArgs?: readonly string[];
  },
): Promise<CoordinatorMcpMount> {
  let tools = buildCoordinatorMcpTools(deps);
  const serverName = deps.serverName ?? CAIRN_COORDINATOR_MCP_SERVER_NAME;
  const bridge = await startHostToolsBridge({
    directory: deps.socketDirectory,
    sessionId: deps.sessionId,
    tools,
    serverName,
    toolEconomy: { maxDirectTools: 24 },
    resources: () => buildCoordinatorSkillResources(deps.skillsDir),
  });

  try {
    const externalServers = buildCredentialFreeMcpServers(deps.externalMcpServers ?? []);
    const bridgeScript = resolveCairnOarMcpBridgeScript();
    const bridgeEntry = buildHostToolsBridgeMcpServer({
      runnerCommand: deps.runnerCommand ?? nodeExecPath(),
      runnerArgs: deps.runnerArgs ?? [bridgeScript, 'mcp-bridge'],
      socketPath: bridge.socketPath,
      name: serverName,
    });

    return {
      bridge,
      get tools() {
        return tools;
      },
      mcpServers: [bridgeEntry, ...externalServers],
      async refreshTools() {
        const nextTools = buildCoordinatorMcpTools(deps);
        await bridge.setTools(nextTools);
        tools = nextTools;
        return nextTools;
      },
      close: () => bridge.close(),
    };
  } catch (error) {
    await bridge.close().catch(() => {});
    throw error;
  }
}
