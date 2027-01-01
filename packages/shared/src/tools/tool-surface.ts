import { TOOL_NAMES } from '../protocol/tool-names.js';

export type ToolSurfaceLayer = 'L0_shared' | 'L1_coordinator' | 'L1_worker' | 'L2_worker_mcp';

export const WATCH_ACTIONS = ['create', 'cancel'] as const;
export type WatchAction = (typeof WATCH_ACTIONS)[number];

export const WATCH_KINDS = ['timer', 'pr', 'webhook', 'script'] as const;
export type WatchKind = (typeof WATCH_KINDS)[number];

export const L0_SHARED_TOOL_NAMES = [
  TOOL_NAMES.askUser,
  TOOL_NAMES.watch,
  TOOL_NAMES.readAttachment,
  TOOL_NAMES.webSearch,
  TOOL_NAMES.webFetch,
] as const;

export const L1_COORDINATOR_CORE_TOOL_NAMES = [
  TOOL_NAMES.dispatchTask,
  TOOL_NAMES.messageTask,
  TOOL_NAMES.inspectTask,
  TOOL_NAMES.listTasks,
  TOOL_NAMES.stopTask,
  TOOL_NAMES.shipTask,
  TOOL_NAMES.archiveTodos,
  TOOL_NAMES.listModels,
  TOOL_NAMES.listMachines,
  TOOL_NAMES.getRuntimeAndQuota,
  TOOL_NAMES.createProject,
  TOOL_NAMES.updateProject,
  TOOL_NAMES.requestSecret,
  TOOL_NAMES.requestCode,
  TOOL_NAMES.requestConnector,
  TOOL_NAMES.memorySearch,
  TOOL_NAMES.memoryWrite,
  TOOL_NAMES.automations,
] as const;

export const COORDINATOR_CORE_TOOL_NAMES_SSOT = [
  TOOL_NAMES.dispatchTask,
  TOOL_NAMES.messageTask,
  TOOL_NAMES.inspectTask,
  TOOL_NAMES.listTasks,
  TOOL_NAMES.stopTask,
  TOOL_NAMES.shipTask,
  TOOL_NAMES.archiveTodos,
  TOOL_NAMES.askUser,
  TOOL_NAMES.listModels,
  TOOL_NAMES.listMachines,
  TOOL_NAMES.getRuntimeAndQuota,
  TOOL_NAMES.createProject,
  TOOL_NAMES.updateProject,
  TOOL_NAMES.requestSecret,
  TOOL_NAMES.requestCode,
  TOOL_NAMES.requestConnector,
  TOOL_NAMES.memorySearch,
  TOOL_NAMES.memoryWrite,
  TOOL_NAMES.automations,
  TOOL_NAMES.watch,
  TOOL_NAMES.readAttachment,
  TOOL_NAMES.webSearch,
  TOOL_NAMES.webFetch,
] as const;

export const L1_WORKER_CORE_TOOL_NAMES = [
  TOOL_NAMES.requestApproval,
  TOOL_NAMES.noActionNeeded,
  TOOL_NAMES.attachFile,
  TOOL_NAMES.readMention,
  TOOL_NAMES.getSecret,
  TOOL_NAMES.offerApp,
  TOOL_NAMES.searchHistory,
  TOOL_NAMES.readHistory,
  TOOL_NAMES.messageCoordinator,
] as const;

export const WORKER_CORE_TOOL_NAMES_SSOT = [
  TOOL_NAMES.askUser,
  TOOL_NAMES.requestApproval,
  TOOL_NAMES.noActionNeeded,
  TOOL_NAMES.attachFile,
  TOOL_NAMES.readAttachment,
  TOOL_NAMES.readMention,
  TOOL_NAMES.getSecret,
  TOOL_NAMES.offerApp,
  TOOL_NAMES.watch,
  TOOL_NAMES.webSearch,
  TOOL_NAMES.webFetch,
  TOOL_NAMES.messageCoordinator,
  TOOL_NAMES.messageTask,
  TOOL_NAMES.searchHistory,
  TOOL_NAMES.readHistory,
] as const;

const L0_SHARED_SET = new Set<string>(L0_SHARED_TOOL_NAMES);
const L1_COORDINATOR_SET = new Set<string>([
  ...L1_COORDINATOR_CORE_TOOL_NAMES,
  TOOL_NAMES.searchHistory,
  TOOL_NAMES.readHistory,
  TOOL_NAMES.cairnDocsSearch,
  'reply',
  TOOL_NAMES.notifyUser,
]);
const L1_WORKER_ONLY_SET = new Set<string>([
  ...L1_WORKER_CORE_TOOL_NAMES,
  TOOL_NAMES.messageTask,
  TOOL_NAMES.callHelper,
  TOOL_NAMES.listHelpers,
  TOOL_NAMES.readHelper,
]);

export function toolSurfaceLayerOf(name: string): ToolSurfaceLayer | null {
  if (L0_SHARED_SET.has(name)) return 'L0_shared';
  if (name.startsWith('connector_')) return 'L2_worker_mcp';
  if (L1_COORDINATOR_SET.has(name)) return 'L1_coordinator';
  if (L1_WORKER_ONLY_SET.has(name) || name.startsWith('machine_') || name.startsWith('browser_')) {
    return 'L1_worker';
  }
  return null;
}

export function isCoordinatorToolAllowed(name: string): boolean {
  if (L0_SHARED_SET.has(name)) return true;
  if (
    name === TOOL_NAMES.attachFile ||
    name === TOOL_NAMES.readMention ||
    name === TOOL_NAMES.offerApp ||
    name === TOOL_NAMES.requestApproval ||
    name === TOOL_NAMES.noActionNeeded ||
    name === TOOL_NAMES.getSecret ||
    name.startsWith('connector_') ||
    name.startsWith('machine_') ||
    name.startsWith('browser_')
  ) {
    return false;
  }
  return L1_COORDINATOR_SET.has(name);
}

export function isWorkerToolAllowed(name: string): boolean {
  if (L0_SHARED_SET.has(name)) return true;
  if (name.startsWith('connector_') || name.startsWith('machine_') || name.startsWith('browser_')) {
    return true;
  }
  return L1_WORKER_ONLY_SET.has(name);
}

export const READ_ATTACHMENT_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    attachmentId: { type: 'string', minLength: 1, maxLength: 500 },
  },
  required: ['attachmentId'],
  additionalProperties: false,
} as const satisfies Readonly<Record<string, unknown>>;

export const WEB_SEARCH_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    query: { type: 'string', minLength: 1, maxLength: 1000 },
    maxResults: { type: 'integer', minimum: 1, maximum: 20 },
    provider: { type: 'string' },
  },
  required: ['query'],
  additionalProperties: false,
} as const satisfies Readonly<Record<string, unknown>>;

export const WEB_FETCH_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    url: { type: 'string', minLength: 1, maxLength: 2000 },
    maxChars: { type: 'integer', minimum: 500, maximum: 24_000 },
  },
  required: ['url'],
  additionalProperties: false,
} as const satisfies Readonly<Record<string, unknown>>;

const WATCH_SHARED_PROPERTIES = {
  action: {
    type: 'string',
    enum: ['create', 'cancel'],
    description: 'Create a new watch or cancel an existing one by watchId.',
  },
  kind: {
    type: 'string',
    enum: ['timer', 'pr', 'webhook', 'script'],
    description: 'Required for action="create": timer, pr, webhook, or script.',
  },
  delaySeconds: { type: 'number', minimum: 1 },
  runAt: { type: ['number', 'string'] },
  prNumber: { type: 'integer', minimum: 1 },
  repo: { type: 'string', minLength: 1 },
  events: {
    type: 'array',
    items: {
      type: 'string',
      enum: ['merged', 'comment', 'review', 'check_failed', 'checks_passed'],
    },
    minItems: 1,
    maxItems: 5,
  },
  headSha: { type: 'string', minLength: 7, maxLength: 64 },
  allowedAuthors: { type: 'array', items: { type: 'string' }, maxItems: 50 },
  selfAuthors: { type: 'array', items: { type: 'string' }, maxItems: 20 },
  maxWakes: { type: 'integer', minimum: 1, maximum: 50 },
  debounceMs: { type: 'integer', minimum: 0, maximum: 300_000 },
  command: { type: 'string', minLength: 1, maxLength: 4_000 },
  intervalSeconds: { type: 'integer', minimum: 5, maximum: 3_600 },
  probeTimeoutSeconds: { type: 'integer', minimum: 1, maximum: 60 },
  expectStdoutRegex: { type: 'string', minLength: 1, maxLength: 200 },
  maxConsecutiveErrors: { type: 'integer', minimum: 1, maximum: 20 },
  timeoutSeconds: { type: 'number', minimum: 10, maximum: 604_800 },
  filter: { type: 'object' },
  note: { type: 'string', minLength: 1, maxLength: 16_000 },
  watchId: { type: 'string', minLength: 1 },
  requestId: { type: 'string', minLength: 1 },
} as const satisfies Readonly<Record<string, unknown>>;

export const WATCH_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: WATCH_SHARED_PROPERTIES,
  required: ['action'],
  additionalProperties: false,
} as const satisfies Readonly<Record<string, unknown>>;

export const COORDINATOR_WATCH_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    ...WATCH_SHARED_PROPERTIES,
    targetThreadId: { type: 'string', minLength: 1 },
    taskId: { type: 'string', minLength: 1 },
  },
  required: ['action'],
  additionalProperties: false,
} as const satisfies Readonly<Record<string, unknown>>;
