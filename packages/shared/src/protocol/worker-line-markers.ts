export const WORKER_MARKER_MAX_FIELD_CHARS = 500;

export interface TextLine {
  readonly text: string;
  readonly inFence: boolean;
}

export interface LabeledField<TLabel extends string> {
  readonly label: TLabel;
  readonly value: string;
}

export function unwrapMarkdown(line: string): string {
  return line
    .trim()
    .replace(/^(?:>\s*)+/, '')
    .replace(/^[-*•]\s+/, '')
    .replace(/[*`]/g, '')
    .trim();
}

export function classifyFences(text: string): TextLine[] {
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

export function parseLabeledFields<TLabel extends string>(
  line: string,
  startsWithLabel: RegExp,
  labelAt: RegExp,
): LabeledField<TLabel>[] | null {
  const unwrapped = unwrapMarkdown(line);
  if (!startsWithLabel.test(unwrapped)) return null;
  const marks = [...unwrapped.matchAll(labelAt)];
  const fields: LabeledField<TLabel>[] = [];
  marks.forEach((mark, index) => {
    const valueStart = (mark.index ?? 0) + mark[0].length;
    const valueEnd =
      index + 1 < marks.length ? (marks[index + 1]?.index ?? unwrapped.length) : unwrapped.length;
    fields.push({
      label: mark[1] as TLabel,
      value: unwrapped.slice(valueStart, valueEnd).trim(),
    });
  });
  return fields;
}
