import { TOOL_NAMES } from '../protocol/tool-names.js';

export type CoordinationToolCategory =
  'owner-comms' | 'task-routing' | 'cross-thread' | 'memory-retrieval';

export type CoordinationMountRole = 'coordinator' | 'worker' | 'both';

export type CoordinationToolTier = 'L1' | 'L2';

export interface CoordinationToolSpec {
  readonly name: string;
  readonly category: CoordinationToolCategory;
  readonly mountRole: CoordinationMountRole;
  readonly tier: CoordinationToolTier;
  readonly helperFamily?: true;
}

/**
 * Single source of truth for active Coordinator and Worker Helper-management
 * tool tiers (L1 `alwaysLoad: true` vs L2 `alwaysLoad: false`).
 *
 * Keeping deterministic array order preserves prompt-cache prefix stability
 * and guarantees `inspect_task` stays adjacent to `list_tasks`.
 */
export const COORDINATION_TOOL_REGISTRY: readonly CoordinationToolSpec[] = [
  // ── 1. Owner Communication & Turn Closure (Coordinator L1) ──
  { name: 'reply_to_owner', category: 'owner-comms', mountRole: 'coordinator', tier: 'L1' },
  { name: 'no_action_needed', category: 'owner-comms', mountRole: 'both', tier: 'L1' },
  { name: TOOL_NAMES.askUser, category: 'owner-comms', mountRole: 'both', tier: 'L1' },

  // ── 2. Task Orchestration & Dispatch (Coordinator L1) ──
  { name: TOOL_NAMES.dispatchTask, category: 'task-routing', mountRole: 'coordinator', tier: 'L1' },
  { name: TOOL_NAMES.steerTask, category: 'task-routing', mountRole: 'coordinator', tier: 'L1' },
  { name: TOOL_NAMES.inspectTask, category: 'task-routing', mountRole: 'coordinator', tier: 'L1' },
  { name: TOOL_NAMES.listTasks, category: 'task-routing', mountRole: 'coordinator', tier: 'L1' },
  { name: TOOL_NAMES.shipTask, category: 'task-routing', mountRole: 'coordinator', tier: 'L1' },
  { name: TOOL_NAMES.stopTask, category: 'task-routing', mountRole: 'coordinator', tier: 'L1' },
  { name: TOOL_NAMES.archiveTodos, category: 'task-routing', mountRole: 'coordinator', tier: 'L1' },
  {
    name: TOOL_NAMES.requestSecret,
    category: 'task-routing',
    mountRole: 'coordinator',
    tier: 'L1',
  },
  { name: TOOL_NAMES.requestCode, category: 'task-routing', mountRole: 'coordinator', tier: 'L1' },

  // ── 4. Memory Core (Coordinator L1) ──
  {
    name: TOOL_NAMES.memorySearch,
    category: 'memory-retrieval',
    mountRole: 'coordinator',
    tier: 'L1',
  },
  {
    name: TOOL_NAMES.memoryWrite,
    category: 'memory-retrieval',
    mountRole: 'coordinator',
    tier: 'L1',
  },

  // ── 2. Low-frequency Task / Settings / Wake Built-ins (Coordinator L2) ──
  { name: TOOL_NAMES.listModels, category: 'task-routing', mountRole: 'coordinator', tier: 'L2' },
  { name: TOOL_NAMES.listMachines, category: 'task-routing', mountRole: 'coordinator', tier: 'L2' },
  {
    name: TOOL_NAMES.getRuntimeInfo,
    category: 'task-routing',
    mountRole: 'coordinator',
    tier: 'L2',
  },
  {
    name: TOOL_NAMES.createProject,
    category: 'task-routing',
    mountRole: 'coordinator',
    tier: 'L2',
  },
  {
    name: TOOL_NAMES.updateProject,
    category: 'task-routing',
    mountRole: 'coordinator',
    tier: 'L2',
  },
  { name: TOOL_NAMES.automations, category: 'task-routing', mountRole: 'coordinator', tier: 'L2' },
  { name: TOOL_NAMES.sendLater, category: 'task-routing', mountRole: 'coordinator', tier: 'L2' },
  { name: TOOL_NAMES.subscribePr, category: 'task-routing', mountRole: 'coordinator', tier: 'L2' },
  { name: TOOL_NAMES.watchUrl, category: 'task-routing', mountRole: 'coordinator', tier: 'L2' },
  {
    name: 'get_settings_snapshot',
    category: 'task-routing',
    mountRole: 'coordinator',
    tier: 'L2',
  },
  { name: TOOL_NAMES.attachment, category: 'task-routing', mountRole: 'coordinator', tier: 'L2' },
  { name: 'archive_project', category: 'task-routing', mountRole: 'coordinator', tier: 'L2' },
  { name: 'delete_project', category: 'task-routing', mountRole: 'coordinator', tier: 'L2' },
  { name: TOOL_NAMES.deleteTodos, category: 'task-routing', mountRole: 'coordinator', tier: 'L2' },
  { name: TOOL_NAMES.completeTask, category: 'task-routing', mountRole: 'coordinator', tier: 'L2' },
  {
    name: TOOL_NAMES.updateTopModelNote,
    category: 'task-routing',
    mountRole: 'coordinator',
    tier: 'L2',
  },

  // ── 3. Cross-Thread Historical Readers (Coordinator L2) ──
  { name: TOOL_NAMES.findThread, category: 'cross-thread', mountRole: 'coordinator', tier: 'L2' },
  { name: TOOL_NAMES.readThread, category: 'cross-thread', mountRole: 'coordinator', tier: 'L2' },

  // ── 4. Retrieval Built-ins (Coordinator L2) ──
  {
    name: TOOL_NAMES.searchHistory,
    category: 'memory-retrieval',
    mountRole: 'coordinator',
    tier: 'L2',
  },
  {
    name: TOOL_NAMES.cairnDocsSearch,
    category: 'memory-retrieval',
    mountRole: 'coordinator',
    tier: 'L2',
  },

  // ── 3. Worker Helper-Management Family (5 L1 + 3 L2; excluded from depth-1 helpers) ──
  {
    name: 'list_helper_options',
    category: 'cross-thread',
    mountRole: 'worker',
    tier: 'L1',
    helperFamily: true,
  },
  {
    name: 'call_helper',
    category: 'cross-thread',
    mountRole: 'worker',
    tier: 'L1',
    helperFamily: true,
  },
  {
    name: 'wait_helpers',
    category: 'cross-thread',
    mountRole: 'worker',
    tier: 'L1',
    helperFamily: true,
  },
  {
    name: 'merge_helper',
    category: 'cross-thread',
    mountRole: 'worker',
    tier: 'L1',
    helperFamily: true,
  },
  {
    name: 'list_helpers',
    category: 'cross-thread',
    mountRole: 'worker',
    tier: 'L1',
    helperFamily: true,
  },
  {
    name: 'send_helper',
    category: 'cross-thread',
    mountRole: 'worker',
    tier: 'L2',
    helperFamily: true,
  },
  {
    name: 'answer_helper',
    category: 'cross-thread',
    mountRole: 'worker',
    tier: 'L2',
    helperFamily: true,
  },
  {
    name: 'stop_helper',
    category: 'cross-thread',
    mountRole: 'worker',
    tier: 'L2',
    helperFamily: true,
  },
] as const;

export const COORDINATOR_L1_TOOL_NAMES: readonly string[] = COORDINATION_TOOL_REGISTRY.filter(
  (spec) => spec.mountRole !== 'worker' && spec.tier === 'L1',
).map((spec) => spec.name);

const COORDINATOR_L1_TOOL_SET: ReadonlySet<string> = new Set(COORDINATOR_L1_TOOL_NAMES);

const HELPER_L1_TOOL_SET: ReadonlySet<string> = new Set(
  COORDINATION_TOOL_REGISTRY.filter((spec) => spec.helperFamily === true && spec.tier === 'L1').map(
    (spec) => spec.name,
  ),
);

export const HELPER_FAMILY_TOOL_NAMES: readonly string[] = COORDINATION_TOOL_REGISTRY.filter(
  (spec) => spec.helperFamily === true,
).map((spec) => spec.name);

/** Derives Coordinator `alwaysLoad` directly from the shared tool registry (defaults to L2 `false`). */
export function coordinatorToolAlwaysLoad(name: string): boolean {
  return COORDINATOR_L1_TOOL_SET.has(name);
}

/** Derives Worker helper-management `alwaysLoad` directly from the shared tool registry (defaults to L2 `false`). */
export function helperToolAlwaysLoad(name: string): boolean {
  return HELPER_L1_TOOL_SET.has(name);
}
