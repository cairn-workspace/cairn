import { UI_SHARED } from '../i18n/ui/shared.js';

export const PHASE_VALUES = [
  'todo',
  'queued',
  'building',
  'needs_input',
  'waiting_merge',
  'done',
  'failed',
  'stopped',
  'closed',
] as const;

export type Phase = (typeof PHASE_VALUES)[number];

export const TODO_LIFECYCLE_VALUES = ['pending', 'running', 'done', 'failed', 'stopped'] as const;

export type TodoLifecycle = (typeof TODO_LIFECYCLE_VALUES)[number];

export const TODO_WAIT_REASON_VALUES = ['none', 'owner', 'system'] as const;

export type TodoWaitReason = (typeof TODO_WAIT_REASON_VALUES)[number];

export const SESSION_PROCESS_STATE_VALUES = ['cold', 'running', 'warm'] as const;

export type SessionProcessState = (typeof SESSION_PROCESS_STATE_VALUES)[number];

export interface BusinessTodoState {
  readonly lifecycle: TodoLifecycle;
  readonly waitReason: TodoWaitReason;
  readonly archived: boolean;
}

export function normalizeLegacyPhase(phase: string): Phase {
  if (phase === 'planning') return 'building';
  if (phase === 'confirm') return 'needs_input';
  if ((PHASE_VALUES as readonly string[]).includes(phase)) return phase as Phase;
  return 'todo';
}

export function businessStateFromPhase(
  phase: Phase | string,
  options?: { readonly archivedAt?: number | null; readonly waitReason?: TodoWaitReason },
): BusinessTodoState {
  const normalized = normalizeLegacyPhase(phase);
  const archived = options?.archivedAt != null || normalized === 'closed';
  switch (normalized) {
    case 'todo':
      return { lifecycle: 'pending', waitReason: options?.waitReason ?? 'none', archived };
    case 'queued':
      return { lifecycle: 'running', waitReason: options?.waitReason ?? 'system', archived };
    case 'building':
      return { lifecycle: 'running', waitReason: options?.waitReason ?? 'none', archived };
    case 'needs_input':
    case 'waiting_merge':
      return { lifecycle: 'running', waitReason: options?.waitReason ?? 'owner', archived };
    case 'done':
      return { lifecycle: 'done', waitReason: 'none', archived };
    case 'failed':
      return { lifecycle: 'failed', waitReason: 'none', archived };
    case 'stopped':
    case 'closed':
      return { lifecycle: 'stopped', waitReason: 'none', archived };
  }
}

export function isOwnerWaitingTodoPhase(phase: string): boolean {
  const normalized = normalizeLegacyPhase(phase);
  return normalized === 'needs_input' || normalized === 'waiting_merge';
}

export function processStateFromSessionStatus(status: string): SessionProcessState {
  switch (status) {
    case 'opening':
    case 'active':
    case 'stopping':
      return 'running';
    case 'warm_idle':
    case 'waiting_approval':
    case 'waiting_question':
    case 'needs_attention':
      return 'warm';
    default:
      return 'cold';
  }
}

export function isOwnerWaitingSessionStatus(status: string): boolean {
  return (
    status === 'waiting_approval' || status === 'waiting_question' || status === 'needs_attention'
  );
}

export type TodoPhaseAction = 'complete' | 'retry' | 'archive' | 'open';

export type TodoLeftControl = 'checkbox' | 'status-icon';

export type TodoContractSection =
  'needs_input' | 'failed' | 'up_next' | 'working' | 'resolved' | 'stopped';

export interface TodoPhaseContractEntry {
  readonly section: TodoContractSection;
  readonly leftControl: TodoLeftControl;
  readonly allowedActions: readonly TodoPhaseAction[];
  readonly primaryAction: TodoPhaseAction;
}

export const TODO_PHASE_CONTRACT: Readonly<Record<Phase, TodoPhaseContractEntry>> = {
  todo: {
    section: 'up_next',
    leftControl: 'checkbox',
    allowedActions: ['complete', 'archive', 'open'],
    primaryAction: 'open',
  },
  queued: {
    section: 'working',
    leftControl: 'checkbox',
    allowedActions: ['complete', 'archive', 'open'],
    primaryAction: 'open',
  },
  building: {
    section: 'working',
    leftControl: 'checkbox',
    allowedActions: ['complete', 'archive', 'open'],
    primaryAction: 'open',
  },
  needs_input: {
    section: 'needs_input',
    leftControl: 'checkbox',
    allowedActions: ['complete', 'archive', 'open'],
    primaryAction: 'open',
  },
  waiting_merge: {
    section: 'needs_input',
    leftControl: 'checkbox',
    allowedActions: ['complete', 'archive', 'open'],
    primaryAction: 'open',
  },
  done: {
    section: 'resolved',
    leftControl: 'status-icon',
    allowedActions: ['archive', 'open'],
    primaryAction: 'open',
  },
  failed: {
    section: 'failed',
    leftControl: 'status-icon',
    allowedActions: ['retry', 'archive', 'open'],
    primaryAction: 'retry',
  },
  stopped: {
    section: 'stopped',
    leftControl: 'status-icon',
    allowedActions: ['retry', 'archive', 'open'],
    primaryAction: 'retry',
  },
  closed: {
    section: 'resolved',
    leftControl: 'status-icon',
    allowedActions: ['open'],
    primaryAction: 'open',
  },
};

export function todoPhaseContract(phase: Phase): TodoPhaseContractEntry {
  return TODO_PHASE_CONTRACT[phase];
}

export function todoAllowsAction(phase: string, action: TodoPhaseAction): boolean {
  const entry = (TODO_PHASE_CONTRACT as Record<string, TodoPhaseContractEntry | undefined>)[phase];
  return entry?.allowedActions.includes(action) ?? false;
}

export function todoLeftControl(phase: string): TodoLeftControl {
  const entry = (TODO_PHASE_CONTRACT as Record<string, TodoPhaseContractEntry | undefined>)[phase];
  return entry?.leftControl ?? 'status-icon';
}

export const PHASE_SEMANTICS: Readonly<Record<Phase, string>> = {
  todo: UI_SHARED['phase.todo.semantics'].zh,
  queued: UI_SHARED['phase.queued.semantics'].zh,
  building: UI_SHARED['phase.building.semantics'].zh,
  needs_input: UI_SHARED['phase.needs_input.semantics'].zh,
  waiting_merge: UI_SHARED['phase.waiting_merge.semantics'].zh,
  done: UI_SHARED['phase.done.semantics'].zh,
  failed: UI_SHARED['phase.failed.semantics'].zh,
  stopped: UI_SHARED['phase.stopped.semantics'].zh,
  closed: UI_SHARED['phase.closed.semantics'].zh,
};

export const IN_PROGRESS_PHASES = ['queued', 'building'] as const;

export const WAITING_PHASES = ['needs_input', 'waiting_merge'] as const;

export function isWaitingPhase(phase: string): boolean {
  return (WAITING_PHASES as readonly string[]).includes(phase);
}

export const ENDED_PHASES = ['done', 'stopped', 'closed'] as const satisfies readonly Phase[];

export function isEndedPhase(phase: string): boolean {
  return (ENDED_PHASES as readonly string[]).includes(phase);
}

export const TERMINAL_TODO_PHASES = [...ENDED_PHASES, 'failed'] as const satisfies readonly Phase[];

export const NON_RUNNING_COMPACTION_PHASES = [
  'todo',
  ...TERMINAL_TODO_PHASES,
] as const satisfies readonly Phase[];

export const ACTIVE_LINKABLE_PHASES = [
  'todo',
  'queued',
  'building',
  'needs_input',
] as const satisfies readonly Phase[];

export function isTerminalTodoPhase(phase: string): boolean {
  return (TERMINAL_TODO_PHASES as readonly string[]).includes(phase);
}

export function isSettledTodoPhase(phase: string): boolean {
  return isTerminalTodoPhase(phase) || phase === 'waiting_merge';
}

export interface TodoStartState {
  phase: string;
  latestBuildId: string | null;
  lastRunAt: number | null;
  hasChanges: boolean;
  hasPlan: boolean;
}

export function isStartedTodo(row: TodoStartState): boolean {
  if ((IN_PROGRESS_PHASES as readonly string[]).includes(row.phase)) return true;
  return row.latestBuildId != null || row.lastRunAt != null || row.hasChanges || row.hasPlan;
}

export function canMoveTodoProject(row: TodoStartState & { sourceKind?: string | null }): boolean {
  return row.phase === 'todo' && !isStartedTodo(row) && row.sourceKind !== 'github-issue';
}

export const ORCHESTRATE_PHASES = ['todo', 'failed'] as const;

export const canOrchestrate = (phase: Phase): boolean =>
  (ORCHESTRATE_PHASES as readonly Phase[]).includes(phase);

export type BoardColumn = 'todo' | 'running' | 'needs_attention' | 'done';

export const EXECUTION_STATES = [
  'idle',
  'queued',
  'running',
  'paused',
  'done',
  'failed',
  'stopped',
] as const;

export type ExecutionState = (typeof EXECUTION_STATES)[number];

export const BLOCKED_BY_REASONS = [
  'none',
  'confirm',
  'input',
  'merge',
  'approval',
  'question',
  'attention',
  'rate_limit',
  'offline',
] as const;

export type BlockedByReason = (typeof BLOCKED_BY_REASONS)[number];

export interface OrthogonalTaskState {
  readonly execution: ExecutionState;
  readonly blockedBy: BlockedByReason;
  readonly archived: boolean;
}

export function orthogonalStateFromPhase(phase: Phase): OrthogonalTaskState {
  switch (phase) {
    case 'todo':
      return { execution: 'idle', blockedBy: 'none', archived: false };
    case 'queued':
      return { execution: 'queued', blockedBy: 'none', archived: false };
    case 'building':
      return { execution: 'running', blockedBy: 'none', archived: false };
    case 'needs_input':
      return { execution: 'paused', blockedBy: 'input', archived: false };
    case 'waiting_merge':
      return { execution: 'paused', blockedBy: 'merge', archived: false };
    case 'done':
      return { execution: 'done', blockedBy: 'none', archived: false };
    case 'failed':
      return { execution: 'failed', blockedBy: 'none', archived: false };
    case 'stopped':
      return { execution: 'stopped', blockedBy: 'none', archived: false };
    case 'closed':
      return { execution: 'stopped', blockedBy: 'none', archived: true };
  }
}

export function boardColumnFromOrthogonal(state: OrthogonalTaskState): BoardColumn {
  if (state.archived || state.execution === 'done' || state.execution === 'stopped') {
    return 'done';
  }
  if (state.execution === 'idle') {
    return 'todo';
  }
  if (state.execution === 'queued' || state.execution === 'running') {
    return 'running';
  }
  return 'needs_attention';
}

export function contractSectionFromOrthogonal(state: OrthogonalTaskState): TodoContractSection {
  if (state.archived || state.execution === 'done') {
    return 'resolved';
  }
  if (state.execution === 'stopped') {
    return 'stopped';
  }
  if (state.execution === 'failed') {
    return 'failed';
  }
  if (state.execution === 'paused') {
    return 'needs_input';
  }
  if (state.execution === 'idle') {
    return 'up_next';
  }
  return 'working';
}

export function boardColumnFor(phase: Phase): BoardColumn | null {
  return boardColumnFromOrthogonal(orthogonalStateFromPhase(phase));
}

export const BOARD_DROP_PHASES: readonly Phase[] = ['todo', 'building', 'done'];

export function canBoardDrop(from: Phase, to: Phase): boolean {
  if (from === to) return false;
  if (from === 'closed') {
    return to === 'todo';
  }
  if (to === 'closed') {
    return boardColumnFor(from) != null && from !== 'done';
  }
  if (!BOARD_DROP_PHASES.includes(to)) return false;
  const src = boardColumnFor(from);
  if (src == null) return false;
  switch (to) {
    case 'todo':
      return src !== 'todo';
    case 'building':
      return src === 'todo' && canOrchestrate(from);
    case 'done':
      return true;
    default:
      return false;
  }
}
