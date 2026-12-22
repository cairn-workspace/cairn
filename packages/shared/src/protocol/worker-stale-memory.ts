export interface WorkerStaleMemoryHint {
  readonly claim: string;
  readonly actual: string;
  readonly topic?: string;
  readonly evidence?: string;
}

const MAX_FIELD_CHARS = 500;
const MAX_HINTS = 10;
const LABEL_AT =
  /(?:^|\s)(STALE_MEMORY_EVIDENCE|STALE_MEMORY_ACTUAL|STALE_MEMORY_TOPIC|STALE_MEMORY_HINT)\s*[:：]/g;
const STARTS_WITH_LABEL =
  /^(?:STALE_MEMORY_EVIDENCE|STALE_MEMORY_ACTUAL|STALE_MEMORY_TOPIC|STALE_MEMORY_HINT)\s*[:：]/;

type StaleMemoryLabel =
  | 'STALE_MEMORY_HINT'
  | 'STALE_MEMORY_TOPIC'
  | 'STALE_MEMORY_ACTUAL'
  | 'STALE_MEMORY_EVIDENCE';

interface StaleMemoryField {
  readonly label: StaleMemoryLabel;
  readonly value: string;
}

interface TextLine {
  readonly text: string;
  readonly inFence: boolean;
}

function unwrapMarkdown(line: string): string {
  return line
    .trim()
    .replace(/^(?:>\s*)+/, '')
    .replace(/^[-*•]\s+/, '')
    .replace(/[*`]/g, '')
    .trim();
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

function staleMemoryFields(line: string): StaleMemoryField[] | null {
  const unwrapped = unwrapMarkdown(line);
  if (!STARTS_WITH_LABEL.test(unwrapped)) return null;
  const marks = [...unwrapped.matchAll(LABEL_AT)];
  const fields: StaleMemoryField[] = [];
  marks.forEach((mark, index) => {
    const valueStart = (mark.index ?? 0) + mark[0].length;
    const valueEnd =
      index + 1 < marks.length ? (marks[index + 1]?.index ?? unwrapped.length) : unwrapped.length;
    fields.push({
      label: mark[1] as StaleMemoryLabel,
      value: unwrapped.slice(valueStart, valueEnd).trim(),
    });
  });
  return fields;
}

function clip(value: string): string {
  return [...value].slice(0, MAX_FIELD_CHARS).join('');
}

function parseInlineShorthand(raw: string): Partial<WorkerStaleMemoryHint> {
  const segments = raw.split(/\s*\|\s*/);
  const first = segments[0]?.trim() ?? '';
  let claim = first;
  let actual: string | undefined;
  let topic: string | undefined;
  let evidence: string | undefined;
  const arrowParts = first.split(/\s*(?:=>|->|→)\s*/);
  if (arrowParts.length >= 2) {
    claim = (arrowParts[0] ?? '').trim();
    actual = arrowParts.slice(1).join(' -> ').trim();
  }
  for (const seg of segments.slice(1)) {
    const kv = /^(topic|actual|evidence)\s*[:：]\s*(.+)$/i.exec(seg.trim());
    if (kv === null) continue;
    const key = (kv[1] ?? '').toLowerCase();
    const val = (kv[2] ?? '').trim();
    if (val === '') continue;
    if (key === 'topic') topic = val;
    else if (key === 'actual') actual = val;
    else if (key === 'evidence') evidence = val;
  }
  return {
    ...(claim !== '' ? { claim } : {}),
    ...(actual !== undefined && actual !== '' ? { actual } : {}),
    ...(topic !== undefined ? { topic } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
  };
}

export function parseWorkerStaleMemoryHints(
  text: string | null | undefined,
): WorkerStaleMemoryHint[] {
  if (text === null || text === undefined || !text.includes('STALE_MEMORY_')) return [];
  const hints: WorkerStaleMemoryHint[] = [];
  let current: { claim: string; actual?: string; topic?: string; evidence?: string } | null = null;

  const flush = () => {
    if (current === null) return;
    if (current.claim !== '' && current.actual !== undefined && current.actual !== '') {
      hints.push({
        claim: clip(current.claim),
        actual: clip(current.actual),
        ...(current.topic !== undefined && current.topic !== ''
          ? { topic: clip(current.topic) }
          : {}),
        ...(current.evidence !== undefined && current.evidence !== ''
          ? { evidence: clip(current.evidence) }
          : {}),
      });
    }
    current = null;
  };

  for (const line of classifyFences(text)) {
    if (line.inFence) continue;
    const fields = staleMemoryFields(line.text);
    if (fields === null) continue;
    for (const field of fields) {
      if (field.value === '') continue;
      if (field.label === 'STALE_MEMORY_HINT') {
        flush();
        const parsed = parseInlineShorthand(field.value);
        if (parsed.claim !== undefined && parsed.claim !== '') {
          current = {
            claim: parsed.claim,
            ...(parsed.actual !== undefined ? { actual: parsed.actual } : {}),
            ...(parsed.topic !== undefined ? { topic: parsed.topic } : {}),
            ...(parsed.evidence !== undefined ? { evidence: parsed.evidence } : {}),
          };
        }
      } else if (current !== null) {
        if (field.label === 'STALE_MEMORY_TOPIC') current.topic = field.value;
        else if (field.label === 'STALE_MEMORY_ACTUAL') current.actual = field.value;
        else if (field.label === 'STALE_MEMORY_EVIDENCE') current.evidence = field.value;
      }
    }
  }
  flush();
  return hints.slice(0, MAX_HINTS);
}

export function stripWorkerStaleMemoryLines(text: string): string {
  if (!text.includes('STALE_MEMORY_')) return text;
  const kept = classifyFences(text).filter(
    (line) => line.inFence || staleMemoryFields(line.text) === null,
  );
  return kept
    .map((line) => line.text)
    .join('\n')
    .replace(/\s+$/, '');
}
