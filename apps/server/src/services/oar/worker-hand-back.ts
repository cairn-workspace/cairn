import {
  linesOutsideCodeFences,
  NEEDS_OWNER_LABEL,
  WORKER_MARKER_MAX_FIELD_CHARS,
} from '@cairn/shared';

const NEEDS_OWNER_INLINE_CODE_RE = new RegExp(
  `^\`${NEEDS_OWNER_LABEL}\\s*([:：])?\`\\s*([:：])?\\s*(.+)$`,
);
const NEEDS_OWNER_PREFIX_RE = new RegExp(`^${NEEDS_OWNER_LABEL}\\s*[:：]`);

function field(line: string, label: string): string | null {
  const match = new RegExp(`^\\s*${label}\\s*[:：]\\s*(.+?)\\s*$`).exec(line);
  if (match === null) return null;
  const value = match[1] ?? '';
  return value === '' ? null : [...value].slice(0, WORKER_MARKER_MAX_FIELD_CHARS).join('');
}

function unwrapNeedsOwnerLine(line: string): string {
  const trimmed = line
    .trim()
    .replace(/^(?:>\s*)+/, '')
    .replace(/^[-*•]\s+/, '')
    .trim();
  if (trimmed.startsWith('`') && trimmed.endsWith('`') && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    if (!inner.includes('`')) return inner.trim();
  }
  const inlineCodeLabel = NEEDS_OWNER_INLINE_CODE_RE.exec(trimmed);
  if (
    inlineCodeLabel !== null &&
    (inlineCodeLabel[1] !== undefined || inlineCodeLabel[2] !== undefined)
  ) {
    return `${NEEDS_OWNER_LABEL}: ${(inlineCodeLabel[3] ?? '').trim()}`;
  }
  for (const delim of ['**', '__', '*'] as const) {
    const esc = delim.replace(/\*/g, '\\*');
    const labelWrapped = new RegExp(
      `^${esc}${NEEDS_OWNER_LABEL}\\s*([:：])?${esc}\\s*([:：])?\\s*(.+)$`,
    ).exec(trimmed);
    if (labelWrapped !== null && (labelWrapped[1] !== undefined || labelWrapped[2] !== undefined)) {
      return `${NEEDS_OWNER_LABEL}: ${(labelWrapped[3] ?? '').trim()}`;
    }
    if (trimmed.startsWith(delim) && trimmed.endsWith(delim) && trimmed.length > delim.length * 2) {
      const inner = trimmed.slice(delim.length, -delim.length).trim();
      if (NEEDS_OWNER_PREFIX_RE.test(inner)) return inner;
    }
  }
  return trimmed;
}

const NO_NEED = /^(?:none|n\/a|nothing|nil|无|没有|不需要)(?![\p{L}\p{N}_-])/iu;

export function parseWorkerNeedsOwner(text: string | null | undefined): string | null {
  if (text === null || text === undefined || !text.includes(NEEDS_OWNER_LABEL)) return null;
  let need: string | null = null;
  for (const line of linesOutsideCodeFences(text)) {
    const next = field(unwrapNeedsOwnerLine(line), NEEDS_OWNER_LABEL);
    if (next !== null) need = next;
  }
  return need === null || NO_NEED.test(need) ? null : need;
}
