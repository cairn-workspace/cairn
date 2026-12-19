import { STATUS_WORDS, type StatusWord } from './board/status-words.js';
import type { GlyphKind } from './components/status-glyph.js';
import { type StatusTone, statusToneInk } from './components/ui/status-chip.js';
import type { Phase } from './fixtures/records.js';

export const IN_FLIGHT_PHASES: ReadonlySet<Phase> = new Set<Phase>(['planning', 'building']);

export const isInFlightPhase = (phase: string): boolean => IN_FLIGHT_PHASES.has(phase as Phase);

export type EndPhase = 'done' | 'failed' | 'stopped' | 'closed';

const END_PHASES: ReadonlySet<Phase> = new Set<EndPhase>(['done', 'failed', 'stopped', 'closed']);

export const isEndPhase = (phase: Phase): phase is EndPhase => END_PHASES.has(phase);

export const ACCENT_INK = 'text-(--accent-text)';

export interface TaskStatus {
  word: StatusWord;
  tone: StatusTone;
  glyph: GlyphKind;
  ink: string;
}

const TASK_STATUS: Record<Phase, Omit<TaskStatus, 'ink'>> = {
  todo: { word: STATUS_WORDS.waiting, tone: 'idle', glyph: 'todo' },
  queued: { word: STATUS_WORDS.queued, tone: 'idle', glyph: 'queued' },
  planning: { word: STATUS_WORDS.planning, tone: 'running', glyph: 'quarter' },
  confirm: { word: STATUS_WORDS.confirm, tone: 'confirm', glyph: 'half' },
  building: { word: STATUS_WORDS.running, tone: 'running', glyph: 'three-quarter' },
  needs_input: { word: STATUS_WORDS.needsAnswer, tone: 'confirm', glyph: 'half' },
  waiting_merge: { word: STATUS_WORDS.waitingMerge, tone: 'confirm', glyph: 'half' },
  done: { word: STATUS_WORDS.done, tone: 'done', glyph: 'done' },
  failed: { word: STATUS_WORDS.failed, tone: 'failed', glyph: 'failed' },
  stopped: { word: STATUS_WORDS.stopped, tone: 'idle', glyph: 'closed' },
  closed: { word: STATUS_WORDS.archived, tone: 'idle', glyph: 'closed' },
};

export function taskStatus(phase: Phase): TaskStatus {
  const status = TASK_STATUS[phase];
  return { ...status, ink: statusToneInk(status.tone) };
}
