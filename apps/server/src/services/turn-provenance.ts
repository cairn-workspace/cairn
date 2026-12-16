import type { TurnOrigin } from '@cairn/shared';
import type { Db } from '../db/client.js';

export const WAKE_PROMPT_PREFIX = '[wake:';
export const CHIEF_ABANDONED_STEP_MS = 120_000;
export const REPORT_PROVENANCE_PREFIX = 'report:';
export const HAND_BACK_PROVENANCE_PREFIX = 'handback:';

const WAKE_PROVENANCE_RE = /^\[wake:\w+\] provenance=(\S+)\n/;

export function turnProvenance(prompt: string | null): string | null {
  return WAKE_PROVENANCE_RE.exec(prompt ?? '')?.[1] ?? null;
}

export function reportProvenance(todoId: string): string {
  return `${REPORT_PROVENANCE_PREFIX}${todoId}`;
}

export function handBackProvenance(todoId: string): string {
  return `${HAND_BACK_PROVENANCE_PREFIX}${todoId}`;
}

export function isHandBackPrompt(prompt: string | null): boolean {
  return turnProvenance(prompt)?.startsWith(HAND_BACK_PROVENANCE_PREFIX) === true;
}

export function turnOriginOf(row: { turnOrigin: TurnOrigin | null | undefined }): TurnOrigin {
  return row.turnOrigin === 'typed' ? 'typed' : 'woken';
}

export function turnOriginOfStep(_db: Pick<Db, 'select'>, _stepId: string | undefined): TurnOrigin {
  // The step table is retired; no record is left to say whether the turn was typed or woken.
  return 'woken';
}
