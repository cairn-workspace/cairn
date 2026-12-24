import {
  HAND_BACK_FOLLOW_UP_LABEL,
  HAND_BACK_LABEL,
  HAND_BACK_LABELS,
  HAND_BACK_SCOPE_LABEL,
} from './prompt-protocol-markers.js';
import {
  classifyFences,
  type LabeledField,
  parseLabeledFields,
  unwrapMarkdown,
  WORKER_MARKER_MAX_FIELD_CHARS,
} from './worker-line-markers.js';

export type WorkerHandBackScope = 'whole' | 'part';

export interface WorkerHandBack {
  readonly reason: string;
  readonly scope: WorkerHandBackScope;
  readonly followUp?: string;
}

const LABEL_GROUP = `${HAND_BACK_FOLLOW_UP_LABEL}|${HAND_BACK_SCOPE_LABEL}|${HAND_BACK_LABEL}`;
const LABEL_AT = new RegExp(`(?:^|\\s)(${LABEL_GROUP})\\s*[:：]`, 'g');
const STARTS_WITH_LABEL = new RegExp(`^(?:${LABEL_GROUP})\\s*[:：]`);

type HandBackLabel = (typeof HAND_BACK_LABELS)[number];

function handBackFields(line: string): LabeledField<HandBackLabel>[] | null {
  return parseLabeledFields<HandBackLabel>(line, STARTS_WITH_LABEL, LABEL_AT);
}

export function linesOutsideCodeFences(text: string): string[] {
  return classifyFences(text)
    .filter((line) => !line.inFence)
    .map((line) => line.text);
}

function clip(value: string): string {
  return [...value].slice(0, WORKER_MARKER_MAX_FIELD_CHARS).join('');
}

export function parseWorkerHandBack(text: string | null | undefined): WorkerHandBack | null {
  if (text === null || text === undefined || !text.includes(HAND_BACK_LABEL)) return null;
  let reason: string | null = null;
  let followUp: string | null = null;
  let scope: WorkerHandBackScope = 'part';
  for (const line of linesOutsideCodeFences(text)) {
    for (const field of handBackFields(line) ?? []) {
      if (field.value === '') continue;
      if (field.label === HAND_BACK_SCOPE_LABEL) {
        scope = field.value.toLowerCase() === 'whole' ? 'whole' : 'part';
      } else if (field.label === HAND_BACK_FOLLOW_UP_LABEL) {
        followUp = clip(field.value);
      } else {
        reason = clip(field.value);
        followUp = null;
        scope = 'part';
      }
    }
  }
  if (reason === null) return null;
  return followUp === null ? { reason, scope } : { reason, scope, followUp };
}

export function stripWorkerHandBackLines(text: string): string {
  if (!text.includes(HAND_BACK_LABEL)) return text;
  const kept = classifyFences(text).filter(
    (line) => line.inFence || handBackFields(line.text) === null,
  );
  return kept
    .map((line) => line.text)
    .join('\n')
    .replace(/\s+$/, '');
}

export function withoutPartialHandBackLine(text: string): string {
  const lines = classifyFences(text);
  const last = lines.at(-1);
  if (last?.inFence !== false) return text;
  const unwrapped = unwrapMarkdown(last.text);
  const couldBecomeLabel =
    last.text.trim() !== '' &&
    (unwrapped === '' ||
      /^[-*•>`\s]+$/.test(last.text) ||
      HAND_BACK_LABELS.some((label) => label.startsWith(unwrapped)));
  if (!couldBecomeLabel) return text;
  return lines
    .slice(0, -1)
    .map((line) => line.text)
    .join('\n');
}
