import { STATUS_WORDS } from './board/status-words.js';
import type { GlyphKind } from './components/status-glyph.js';
import type { StatusTone } from './components/ui/status-chip.js';
import type { Phase } from './fixtures/records.js';

export const IN_FLIGHT_PHASES: ReadonlySet<Phase> = new Set<Phase>(['planning', 'building']);

export const isInFlightPhase = (phase: string): boolean => IN_FLIGHT_PHASES.has(phase as Phase);

export type EndPhase = 'done' | 'failed' | 'stopped' | 'closed';

const END_PHASES: ReadonlySet<Phase> = new Set<EndPhase>(['done', 'failed', 'stopped', 'closed']);

export const isEndPhase = (phase: Phase): phase is EndPhase => END_PHASES.has(phase);

export const ACCENT_INK = 'text-(--accent-text)';
export const RUNNING_INK = 'text-running-text';
const QUIET_INK = 'text-content-secondary';
const FAILED_INK = 'text-destructive';

export interface TaskStatus {
  word: string;
  tone: StatusTone;
  glyph: GlyphKind;
  ink: string;
}

const TASK_STATUS: Record<Phase, TaskStatus> = {
  todo: { word: '待开始', tone: 'idle', glyph: 'todo', ink: QUIET_INK },
  queued: { word: '运行中', tone: 'idle', glyph: 'queued', ink: QUIET_INK },
  planning: { word: '规划中', tone: 'running', glyph: 'quarter', ink: QUIET_INK },
  confirm: { word: '确认', tone: 'confirm', glyph: 'half', ink: ACCENT_INK },
  building: { word: '执行中', tone: 'running', glyph: 'three-quarter', ink: RUNNING_INK },
  needs_input: { word: '待回答', tone: 'confirm', glyph: 'half', ink: ACCENT_INK },
  waiting_merge: {
    word: STATUS_WORDS.waitingMerge,
    tone: 'confirm',
    glyph: 'half',
    ink: ACCENT_INK,
  },
  done: { word: STATUS_WORDS.done, tone: 'done', glyph: 'done', ink: QUIET_INK },
  failed: { word: STATUS_WORDS.failed, tone: 'failed', glyph: 'failed', ink: FAILED_INK },
  stopped: { word: STATUS_WORDS.stopped, tone: 'idle', glyph: 'closed', ink: QUIET_INK },
  closed: { word: STATUS_WORDS.archived, tone: 'idle', glyph: 'closed', ink: QUIET_INK },
};

export function taskStatus(phase: Phase): TaskStatus {
  return TASK_STATUS[phase];
}
