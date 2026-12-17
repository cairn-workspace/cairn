import { UI_SHARED } from './i18n/ui/shared.js';

export const PHASE_VALUES = [
  'todo',
  'queued',
  'planning',
  'confirm',
  'building',
  'needs_input',
  'waiting_merge',
  'done',
  'failed',
  'stopped',
  'closed',
] as const;

export type Phase = (typeof PHASE_VALUES)[number];

export type TodoPhaseAction = 'complete' | 'retry' | 'archive' | 'open';

export type TodoLeftControl = 'checkbox' | 'status-icon';

export type TodoContractSection = 'needs_input' | 'failed' | 'up_next' | 'working' | 'resolved';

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
  planning: {
    section: 'working',
    leftControl: 'checkbox',
    allowedActions: ['complete', 'archive', 'open'],
    primaryAction: 'open',
  },
  confirm: {
    section: 'needs_input',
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
    section: 'resolved',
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
  planning: UI_SHARED['phase.planning.semantics'].zh,
  confirm: UI_SHARED['phase.confirm.semantics'].zh,
  building: UI_SHARED['phase.building.semantics'].zh,
  needs_input: UI_SHARED['phase.needs_input.semantics'].zh,
  waiting_merge: UI_SHARED['phase.waiting_merge.semantics'].zh,
  done: UI_SHARED['phase.done.semantics'].zh,
  failed: UI_SHARED['phase.failed.semantics'].zh,
  stopped: UI_SHARED['phase.stopped.semantics'].zh,
  closed: UI_SHARED['phase.closed.semantics'].zh,
};

export const IN_PROGRESS_PHASES = ['queued', 'planning', 'building'] as const;

export const WAITING_PHASES = ['confirm', 'needs_input', 'waiting_merge'] as const;

export function isWaitingPhase(phase: string): boolean {
  return (WAITING_PHASES as readonly string[]).includes(phase);
}

export const ENDED_PHASES = ['done', 'stopped', 'closed'] as const;

export function isEndedPhase(phase: string): boolean {
  return (ENDED_PHASES as readonly string[]).includes(phase);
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

export const BOARD_COLUMN_TODO = UI_SHARED['board.column.todo'].zh;
export const BOARD_COLUMN_RUNNING = UI_SHARED['board.column.running'].zh;
export const BOARD_COLUMN_NEEDS_ATTENTION = UI_SHARED['board.column.needs_attention'].zh;
export const BOARD_COLUMN_DONE = UI_SHARED['board.column.done'].zh;

export const BOARD_COLUMNS = [
  BOARD_COLUMN_TODO,
  BOARD_COLUMN_RUNNING,
  BOARD_COLUMN_NEEDS_ATTENTION,
  BOARD_COLUMN_DONE,
] as const;

export type BoardColumn = (typeof BOARD_COLUMNS)[number];

export function boardColumnFor(phase: Phase): BoardColumn | null {
  switch (phase) {
    case 'todo':
      return BOARD_COLUMN_TODO;
    case 'queued':
    case 'planning':
    case 'building':
      return BOARD_COLUMN_RUNNING;
    case 'confirm':
    case 'needs_input':
    case 'waiting_merge':
    case 'failed':
      return BOARD_COLUMN_NEEDS_ATTENTION;
    case 'done':
    case 'stopped':
    case 'closed':
      return BOARD_COLUMN_DONE;
  }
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
      return src !== BOARD_COLUMN_TODO;
    case 'building':
      return src === BOARD_COLUMN_TODO && canOrchestrate(from);
    case 'done':
      return true;
    default:
      return false;
  }
}
