import {
  classifyFences,
  type LabeledField,
  parseLabeledFields,
  WORKER_MARKER_MAX_FIELD_CHARS,
} from './worker-line-markers.js';

export interface WorkerStaleMemoryHint {
  readonly claim: string;
  readonly actual: string;
  readonly topic?: string;
  readonly evidence?: string;
}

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

function staleMemoryFields(line: string): LabeledField<StaleMemoryLabel>[] | null {
  return parseLabeledFields<StaleMemoryLabel>(line, STARTS_WITH_LABEL, LABEL_AT);
}

function clip(value: string): string {
  return [...value].slice(0, WORKER_MARKER_MAX_FIELD_CHARS).join('');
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
