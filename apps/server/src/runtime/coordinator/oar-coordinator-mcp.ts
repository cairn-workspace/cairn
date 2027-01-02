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
  COORDINATOR_CORE_TOOL_NAMES_SSOT,
  CREATE_PROJECT_TOOL_DEF,
  filterToolsForMcpTier,
  MEMORY_TOOL_CATALOG,
  THINKING_LEVELS,
  TODO_MODES,
  TOOL_NAMES,
  WEB_FETCH_TOOL_INPUT_SCHEMA,
  WEB_SEARCH_TOOL_INPUT_SCHEMA,
  webProviderSchema,
} from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';
import type { Db } from '../../db/client.js';
import { executeWebFetch } from '../../integrations/web-fetch.js';
import { executeWebSearch } from '../../integrations/web-search.js';
import { BUNDLED_FORM } from '../../system/bundle-form.js';
import { FORBIDDEN_COORDINATOR_TOOL_NAMES } from './agent-settings-control-plane.js';
import {
  buildCoordinatorCommunicationTools,
  COORDINATOR_COMMUNICATION_TOOL_NAMES,
} from './communication-tools.js';
import { coordinatorAttachmentTool } from './coordinator-attachment-tool.js';
import { TASK_LIST_MAX_LIMIT, TASK_LIST_SECTIONS } from './coordinator-task-list.js';
import { coordinatorCardTools } from './oar-coordinator-card-tools.js';
import {
  createCoordinatorDispatchRuntime,
  DISPATCH_SCOPE_TOOL_PROPERTIES,
  handleDispatchTask,
  handleMessageTask,
  handleShipTask,
  handleStopTask,
} from './oar-coordinator-mcp-dispatch.js';
import {
  buildCoordinatorSkillResources,
  cairnDocsSearchTool,
  coordinatorActionTools,
  createCoordinatorQueryRuntime,
  handleArchiveTodos,
  handleAskUser,
  handleAutomations,
  handleCreateProject,
  handleGetRuntimeAndQuota,
  handleInspectTask,
  handleListMachines,
  handleListModels,
  handleListTasks,
  handleMemorySearch,
  handleMemoryWrite,
  handleUpdateProject,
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
  TASK_ID_PARAM_DESCRIPTION,
} from './oar-coordinator-mcp-validation.js';
import { coordinatorWakeTools } from './oar-coordinator-mcp-wake-tools.js';
import { refuseRestrictedTurnTool } from './report-turn.js';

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

export const COORDINATOR_CORE_TOOL_NAMES = COORDINATOR_CORE_TOOL_NAMES_SSOT;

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
        'Delegate coding, prototyping, or verification asynchronously to a fresh isolated Worker; end your turn to wait. Route via list_tasks (includeArchived: true for archived): unarchived w/ session -> message_task; unstarted -> dispatch_task with taskId (start: false updates Up next); archived -> dispatch_task with sourceTaskId; bare dispatch_task is only for genuinely independent new deliverables (distinct title). Lookup follow-ups: small fix -> message_task(taskId, mode: "execute"); larger/separate -> dispatch_task(sourceTaskId). Offline target machine -> ask_user (wait -> dispatch targeting it to park, vs online). Low runner memory saves to Up next for auto-start. Multi-project thread naming no project -> ask_user.',
      inputSchema: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description:
              'Concise specific task title in the owner’s language naming the concrete work—never a generic verb like "排查并修复" and never the owner’s raw message truncated. Omit only when continuing via taskId, sourceTaskId, or supersedesTaskId.',
          },
          prompt: {
            type: 'string',
            description:
              'Task requirement for wake/automation turns or non-owner dispatches. On normal owner chat turns, omit it so the server forwards the owner’s verbatim message automatically.',
          },
          targetPaths: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional repo-relative file paths or symbols already known from chat, memory, or prior tasks so the Worker skips blind search. Omit when none are known.',
          },
          scopeQuotes: {
            type: 'array',
            items: { type: 'string' },
            description:
              'The parts of the owner’s current message(s) that are about this task, copied exactly, with any sentence they share; needed for 2+ tasks from one turn, omitted when one task gets everything. Work with a shared context stays one task, independent results are separate tasks. A picture or file goes along when its attachment line is quoted too: when the words do not say which task it is about, look at it first.',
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
          accountId: {
            type: 'string',
            description:
              'Optional runner account ID (from `get_runtime_and_quota`) to pin this Worker to a specific signed-in account on the target runner. Omit to let balanced routing pick automatically.',
          },
          model: {
            type: 'string',
            description:
              'Optional model override (`provider/modelId`) when the owner names a model in chat, Memory, or Project Instructions; call `list_models` first if unsure of the exact model ID, or omit to use the 1st available model in 常用模型. A model the owner named with @, `[name](model:<provider/modelId>)`, always wins; when several are named, dispatch once per model.',
          },
          effort: {
            type: 'string',
            enum: [...THINKING_LEVELS],
            description:
              'Optional reasoning effort override. Omit to preserve the selected model’s default.',
          },
          mode: {
            type: 'string',
            enum: [...TODO_MODES],
            description:
              'Optional task execution mode: "lookup" for read-only investigation/Q&A (no merge card), "plan" for design/planning, or "execute" (default) for implementation.',
          },
          taskId: {
            type: 'string',
            description:
              'Existing unarchived task ID to start or update in place; reuses that task row and inherits its requirement, known paths, decisions, attachments, projectId and machine/model unless overridden. Mutually exclusive with sourceTaskId.',
          },
          sourceTaskId: {
            type: 'string',
            description:
              'Prior task ID (finished or archived) that this new linked task hands off from or continues; the new task inherits its requirement, known paths, decisions, attachments and project. Mutually exclusive with taskId.',
          },
          supersedesTaskId: {
            type: 'string',
            description:
              'Optional prior failed or stopped task ID that this new dispatch retries, hands off from, and supersedes. The server automatically inherits that task’s full original requirement, known paths, owner decisions, attachments, and project.',
          },
          start: {
            type: 'boolean',
            description:
              'Default true. Pass false to save a new task or append to an unstarted taskId under Up next without starting a Worker (e.g. "先记下来，先别开始"). Start later with dispatch_task and its taskId.',
          },
          autoStartAfterTaskId: {
            type: 'string',
            description:
              'Optional prerequisite task ID when start is false: once that task finishes, the server automatically launches this Up next task (falling back to memory-deferred auto-start if runner memory is low).',
          },
          ownerMessageIds: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional owner message IDs from this conversation whose verbatim words and attachments should be included in the task alongside any current-turn owner message.',
          },
          ...DISPATCH_SCOPE_TOOL_PROPERTIES,
          mergeRequestQuote: { type: 'string', description: MERGE_REQUEST_QUOTE_DESCRIPTION },
        },
        required: [],
        additionalProperties: false,
      },
      invoke: (args) => handleDispatchTask(deps, dispatchRuntime, args),
    },
    {
      name: TOOL_NAMES.messageTask,
      description:
        'Send a message to an in-flight OAR Worker (mid-run adjustments or added constraints, pre-landing verification rework on a just-finished task, or continue a task the owner explicitly named): unarchived tasks with a session (running, done, failed, stopped, needs_input, or waiting_merge) resume in place via followup_resume; unstarted Up next tasks (taskId) append the note and ownerMessageIds in place without starting a Worker. Never send unrelated work into an in-flight task or archived tasks.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          taskId: { type: 'string', description: TASK_ID_PARAM_DESCRIPTION },
          text: {
            type: 'string',
            description:
              'Your own note, such as a fact from another task. In a turn with an owner message it goes together with scopeQuotes; without text the whole owner message is forwarded.',
          },
          scopeQuotes: {
            type: 'array',
            items: { type: 'string' },
            description:
              'The parts of the owner’s current message that are about this task, copied exactly. Only these are forwarded: quote an attachment line to send that picture or file, and look at it first when the words do not say which task it is about. Nothing in it about this task: do not call.',
          },
          targetPaths: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional repo-relative file paths or symbols already known so the Worker skips blind search.',
          },
          ownerMessageIds: {
            type: 'array',
            items: { type: 'string' },
            description:
              'IDs of earlier owner messages of this conversation to forward word for word.',
          },
          mode: {
            type: 'string',
            enum: [...TODO_MODES],
            description:
              'Optional mode update when messaging an unarchived task (e.g. mode: "execute" promotes lookup -> execute or plan -> execute in place).',
          },
          autoStartAfterTaskId: {
            type: 'string',
            description:
              'Optional prerequisite task ID when updating an unstarted Up next task (phase="todo"): once that task finishes, the server automatically launches this task.',
          },
          mergeRequestQuote: { type: 'string', description: MERGE_REQUEST_QUOTE_DESCRIPTION },
          clientMessageId: {
            type: 'string',
            description:
              'Optional idempotency key; omit to let the server deduplicate repeated forwards automatically.',
          },
        },
        required: [],
        additionalProperties: false,
      },
      invoke: (args) => handleMessageTask(deps, dispatchRuntime, args),
    },
    {
      name: TOOL_NAMES.shipTask,
      description:
        'Merge/ship a finished project task Worker session into its target branch (atomic local merge into baseBranch for local repos, or push/PR for GitHub repos). It merges at once when ownerQuote matches the owner in this turn, or when the merge request recorded on the task still stands; otherwise it shows the owner the merge card. When asked how to wrap up multiple finished tasks, inspect them first and propose a concrete merge/archive plan via ask_user before merging.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          taskId: { type: 'string', description: TASK_ID_PARAM_DESCRIPTION },
          headSha: {
            type: 'string',
            description:
              'Optional 40-char commit SHA to bind landing authorization to; rejects with head-moved and issues a fresh confirmation card if the task branch moved.',
          },
          ownerQuote: {
            type: 'string',
            description:
              'The owner\'s own words from this turn that ask for this merge, copied exactly (e.g. "合并 #12"). Leave it out when the owner did not ask in this turn.',
          },
        },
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
          taskId: { type: 'string', description: TASK_ID_PARAM_DESCRIPTION },
          reason: { type: 'string' },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleStopTask(deps, dispatchRuntime, args),
    },
    {
      name: TOOL_NAMES.inspectTask,
      description:
        'Read-only inspection of an OAR Worker status, stream window, trace metadata, and persisted lastLandingAttempt. Pass beforeSeq (from nextBeforeSeq, mutually exclusive with afterSeq) to paginate backward through older events. With a taskId for a task that was never dispatched, returns the recorded request instead.',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          taskId: { type: 'string', description: TASK_ID_PARAM_DESCRIPTION },
          limit: { type: 'number' },
          afterSeq: { type: 'number' },
          beforeSeq: { type: 'number' },
        },
        additionalProperties: false,
      },
      invoke: (args) => handleInspectTask(deps, queryRuntime, args),
    },
    {
      name: TOOL_NAMES.listTasks,
      description:
        'Read-only list of team tasks (taskId, sessionId, runtimeSessionId, streamPath, workspacePath, branch, link [title](todo:<id>) for citations, status group, model, accountId, machine online state, archived flag, last activity, newest first) plus online computers, pendingQuestions/pendingApprovals cards awaiting owner input, totalCount, and explicit window metadata; call when the owner refers to a task, wants to hand another task session location to a Worker, or before dispatching. By default returns non-archived open tasks plus non-archived tasks resolved in the last 24 hours (window + omittedOlderResolved + totalCount are always reported so totals are never misstated); sinceHours overrides the 24h cutoff; includeArchived: true includes archived tasks (archived: true) and lifts that cutoff; non-empty query searches non-archived resolved tasks of any age. Logs: inspect_task.',
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'array',
            items: { type: 'string', enum: [...TASK_LIST_SECTIONS] },
            description:
              'Status groups to include: working (queued or running), needs_input (waiting for the owner; status result_ready is a finished research task whose result the owner has not settled yet), failed, up_next (recorded, not started), resolved (done, stopped or closed).',
          },
          query: {
            type: 'string',
            description: 'Words from the task title or request, in any language.',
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
              'Default false. Set true to include archived tasks (each with archived: true).',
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
          taskIds: {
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
        required: ['taskIds'],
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
      name: TOOL_NAMES.getRuntimeAndQuota,
      description:
        'Read-only runtime identity and account quota overview: returns active Coordinator harness/model/machine/account plus (when read-settings permission is enabled) every machine and vendor account pool with 5h/weekly quota windows and reset times, quotaSummary, providers, tool permissions, and project configs (shipInstruction, landingMode, proactivity, baseBranch). Never returns API keys, tokens, cookies, localPath, or secrets.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      invoke: () => handleGetRuntimeAndQuota(deps),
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
        'Update structured project settings (name, description, instructions, shipInstruction, baseBranch, proactivity, maxConcurrent, group, icon, color)—not repo facts/lessons or owner preferences (use memory_write for those). Call get_runtime_and_quota first when inspecting existing project settings. Restricted or high-risk settings (repoKind, githubRepo, localPath, localMachineId, repositories, landingMode, evidenceStore, modelOverrides) are refused and return a direct link button to Project Settings.',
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
          proactivity: {
            type: 'string',
            enum: ['conservative', 'balanced', 'proactive'],
            description:
              'Default autonomy level for Workers in this project (default: "balanced").',
          },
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
      description: MEMORY_TOOL_CATALOG.memoryWrite.coordinatorDescription,
      inputSchema: MEMORY_TOOL_CATALOG.memoryWrite.inputSchema,
      invoke: (args) => handleMemoryWrite(deps, queryRuntime, args),
    },
    {
      name: TOOL_NAMES.automations,
      description:
        'List, create, update, pause, resume, or delete team schedules and automations (cron, one-time runAt, or event triggers). Create it once you know what to watch or do; for an interval, threshold or end date the owner did not give, take the usual value and tell them.',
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
      name: TOOL_NAMES.webSearch,
      alwaysLoad: true,
      annotations: { readOnlyHint: true },
      description:
        'Quick read-only web search using Cairn built-in multi-engine search. Use for short external lookups before opening a full Worker task.',
      inputSchema: WEB_SEARCH_TOOL_INPUT_SCHEMA,
      invoke: async (args) => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) throw new Error('web_search requires a non-empty query');
        const parsedProvider =
          typeof args.provider === 'string' ? webProviderSchema.safeParse(args.provider) : null;
        const maxResults =
          typeof args.maxResults === 'number' && Number.isFinite(args.maxResults)
            ? Math.min(20, Math.max(1, Math.trunc(args.maxResults)))
            : 5;
        return executeWebSearch(
          {
            db: deps.db,
            box: deps.secretBox,
            ...(deps.webSearchFetch !== undefined ? { fetchImpl: deps.webSearchFetch } : {}),
          },
          deps.teamId,
          {
            query,
            maxResults,
            ...(parsedProvider?.success ? { provider: parsedProvider.data } : {}),
          },
          deps.turnAbortSignal?.(),
        );
      },
    },
    {
      name: TOOL_NAMES.webFetch,
      alwaysLoad: true,
      annotations: { readOnlyHint: true },
      description:
        'Quick read-only fetch of a public http/https URL (returns title and readable text, no cookies/PII, SSRF-protected). Use to read a link the owner shared or found via web_search; for private/authenticated pages use a Worker with connectors or browser.',
      inputSchema: WEB_FETCH_TOOL_INPUT_SCHEMA,
      invoke: async (args) => {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        if (!url) throw new Error('web_fetch requires a non-empty url');
        const maxChars =
          typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)
            ? args.maxChars
            : undefined;
        return executeWebFetch(
          { url, ...(maxChars !== undefined ? { maxChars } : {}) },
          deps.webSearchFetch !== undefined ? { fetchImpl: deps.webSearchFetch } : undefined,
        );
      },
    },
    {
      name: TOOL_NAMES.askUser,
      description:
        'Ask the owner structured questions; rendered as a Needs You card above the composer. Write any list, table, or summary the question refers to in the message before calling ask_user—never refer to content "above" that you have not written. Keep question text concise plain/inline prose only—never embed ![...](attachment:...) tokens, images, or HTML prototypes inside ask_user (delegate HTML prototypes to a worker via dispatch_task so Cairn renders them inline above the card). To ask whether a finished task may be merged, pass its workerSessionId as mergeSessionId with one question and empty options: Cairn writes the options, shows the exact version, and starts the merge itself when the owner confirms, so never call ship_task after that answer.',
      inputSchema: COORDINATOR_ASK_USER_INPUT_SCHEMA,
      invoke: (args) => handleAskUser(deps, queryRuntime, args),
    },
    ...coordinatorCardTools(deps),
  ];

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
    ...buildCoordinatorCommunicationTools(deps),
  ].map((tool) => {
    const cleanDesc = tool.description?.replace(
      'Quiet automation results end with exactly <noop/>.',
      'For quiet automation checks with nothing worth telling the owner, close with no_action_needed.',
    );
    return {
      ...tool,
      ...(cleanDesc !== undefined ? { description: cleanDesc } : {}),
      alwaysLoad: tool.alwaysLoad ?? true,
    };
  });
  const requiredNames = new Set<string>([
    ...COORDINATOR_CORE_TOOL_NAMES,
    ...COORDINATOR_COMMUNICATION_TOOL_NAMES,
  ]);
  const seenNames = new Set<string>();
  const combinedTools: HostToolDefinition[] = [];
  for (const tool of builtInTools) {
    if (FORBIDDEN_COORDINATOR_TOOL_NAMES.has(tool.name) && !requiredNames.has(tool.name)) continue;
    if (seenNames.has(tool.name)) continue;
    seenNames.add(tool.name);
    combinedTools.push(tool);
  }
  return filterToolsForMcpTier('coordinator', combinedTools)
    .map((tool) =>
      tool.name === 'dispatch_task'
        ? {
            ...tool,
            invoke: (args: Record<string, unknown>) =>
              dispatchRuntime.dispatchOncePerTurn(args, () => tool.invoke(args)),
          }
        : tool.name === 'message_task'
          ? {
              ...tool,
              invoke: (args: Record<string, unknown>) =>
                dispatchRuntime.messageOncePerTurn(args, () => tool.invoke(args)),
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
const COORDINATOR_TOOLS_REFRESH_ACK_MS = 1_500;

function assertRequiredCoordinatorTools(tools: readonly HostToolDefinition[]): void {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const name of [...COORDINATOR_CORE_TOOL_NAMES, ...COORDINATOR_COMMUNICATION_TOOL_NAMES]) {
    const tool = byName.get(name);
    if (tool === undefined || tool.alwaysLoad !== true) {
      throw new Error(`coordinator MCP tool set is missing required tool: ${name}`);
    }
  }
}

export async function mountCoordinatorMcpServers(
  deps: CoordinatorMcpDeps & {
    readonly socketDirectory: string;
    readonly serverName?: string;
    readonly runnerCommand?: string;
    readonly runnerArgs?: readonly string[];
    readonly refreshAckTimeoutMs?: number;
  },
): Promise<CoordinatorMcpMount> {
  const initialTools = buildCoordinatorMcpTools(deps);
  assertRequiredCoordinatorTools(initialTools);
  const tools = initialTools;
  const serverName = deps.serverName ?? CAIRN_COORDINATOR_MCP_SERVER_NAME;
  const bridge = await startHostToolsBridge({
    directory: deps.socketDirectory,
    sessionId: deps.sessionId,
    tools,
    serverName,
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

    let refreshQueue: Promise<unknown> = Promise.resolve();
    const refreshAckTimeoutMs = deps.refreshAckTimeoutMs ?? COORDINATOR_TOOLS_REFRESH_ACK_MS;
    return {
      bridge,
      get tools() {
        return bridge.tools;
      },
      mcpServers: [bridgeEntry, ...externalServers],
      refreshTools() {
        const run = refreshQueue.then(async () => {
          const nextTools = buildCoordinatorMcpTools(deps);
          assertRequiredCoordinatorTools(nextTools);
          await bridge.setTools(nextTools, { waitForToolsListMs: refreshAckTimeoutMs });
          return bridge.tools;
        });
        refreshQueue = run.catch(() => {});
        return run;
      },
      close: () => bridge.close(),
    };
  } catch (error) {
    await bridge.close().catch(() => {});
    throw error;
  }
}
