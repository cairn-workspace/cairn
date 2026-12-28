import { WAKE_PROMPT_PREFIX, WAKE_PROVENANCE_LINE_RE } from '@cairn/shared';

export { WAKE_PROMPT_PREFIX };
export const HAND_BACK_PROVENANCE_PREFIX = 'handback:';

export function turnProvenance(prompt: string | null): string | null {
  return WAKE_PROVENANCE_LINE_RE.exec(prompt ?? '')?.[1] ?? null;
}

export function handBackProvenance(todoId: string): string {
  return `${HAND_BACK_PROVENANCE_PREFIX}${todoId}`;
}

export function isHandBackPrompt(prompt: string | null): boolean {
  return turnProvenance(prompt)?.startsWith(HAND_BACK_PROVENANCE_PREFIX) === true;
}
