export type WorkerHandBackScope = 'whole' | 'part';

export interface WorkerHandBack {
  readonly reason: string;
  readonly scope: WorkerHandBackScope;
  readonly followUp?: string;
}

const MAX_FIELD_CHARS = 500;
const LABEL_AT = /(?:^|\s)(HAND_BACK_FOLLOW_UP|HAND_BACK_SCOPE|HAND_BACK)\s*[:：]/g;
const STARTS_WITH_LABEL = /^(?:HAND_BACK_FOLLOW_UP|HAND_BACK_SCOPE|HAND_BACK)\s*[:：]/;

interface HandBackLine {
  readonly label: 'HAND_BACK' | 'HAND_BACK_FOLLOW_UP' | 'HAND_BACK_SCOPE';
  readonly value: string;
}

function unwrapMarkdown(line: string): string {
  return line
    .trim()
    .replace(/^(?:>\s*)+/, '')
    .replace(/^[-*•]\s+/, '')
    .replace(/[*`]/g, '')
    .trim();
}

function handBackFields(line: string): HandBackLine[] | null {
  const unwrapped = unwrapMarkdown(line);
  if (!STARTS_WITH_LABEL.test(unwrapped)) return null;
  const marks = [...unwrapped.matchAll(LABEL_AT)];
  const fields: HandBackLine[] = [];
  marks.forEach((mark, index) => {
    const valueStart = (mark.index ?? 0) + mark[0].length;
    const valueEnd =
      index + 1 < marks.length ? (marks[index + 1]?.index ?? unwrapped.length) : unwrapped.length;
    fields.push({
      label: mark[1] as HandBackLine['label'],
      value: unwrapped.slice(valueStart, valueEnd).trim(),
    });
  });
  return fields;
}

interface TextLine {
  readonly text: string;
  readonly inFence: boolean;
}

function classifyFences(text: string): TextLine[] {
  const out: TextLine[] = [];
  let fence: { marker: '`' | '~'; length: number } | null = null;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (match !== null) {
      const seq = match[1] ?? '';
      const marker = seq[0] === '~' ? '~' : '`';
      const length = seq.length;
      const rest = match[2] ?? '';
      if (fence === null) {
        if (marker === '~' || !rest.includes('`')) {
          fence = { marker, length };
          out.push({ text: line, inFence: true });
          continue;
        }
      } else if (fence.marker === marker && length >= fence.length && rest.trim() === '') {
        fence = null;
        out.push({ text: line, inFence: true });
        continue;
      }
    }
    out.push({ text: line, inFence: fence !== null });
  }
  return out;
}

export function linesOutsideCodeFences(text: string): string[] {
  return classifyFences(text)
    .filter((line) => !line.inFence)
    .map((line) => line.text);
}

function clip(value: string): string {
  return [...value].slice(0, MAX_FIELD_CHARS).join('');
}

export function parseWorkerHandBack(text: string | null | undefined): WorkerHandBack | null {
  if (text === null || text === undefined || !text.includes('HAND_BACK')) return null;
  let reason: string | null = null;
  let followUp: string | null = null;
  let scope: WorkerHandBackScope = 'part';
  for (const line of linesOutsideCodeFences(text)) {
    for (const field of handBackFields(line) ?? []) {
      if (field.value === '') continue;
      if (field.label === 'HAND_BACK_SCOPE') {
        scope = field.value.toLowerCase() === 'whole' ? 'whole' : 'part';
      } else if (field.label === 'HAND_BACK_FOLLOW_UP') {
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
  if (!text.includes('HAND_BACK')) return text;
  const kept = classifyFences(text).filter(
    (line) => line.inFence || handBackFields(line.text) === null,
  );
  return kept
    .map((line) => line.text)
    .join('\n')
    .replace(/\s+$/, '');
}

const HAND_BACK_LABELS = ['HAND_BACK', 'HAND_BACK_FOLLOW_UP', 'HAND_BACK_SCOPE'];

export function withoutPartialHandBackLine(text: string): string {
  const lines = classifyFences(text);
  const last = lines.at(-1);
  if (last === undefined || last.inFence) return text;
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
