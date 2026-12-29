export const DRAWN_DIAGRAM_TYPES: ReadonlySet<string> = new Set([
  'flowchart',
  'sequence',
  'state',
  'class',
  'er',
  'gantt',
  'pie',
  'mindmap',
  'timeline',
  'xychart',
  'quadrantChart',
  'gitGraph',
  'journey',
]);

const FENCE_LINE = /^(\s*)(`{3,}|~{3,})(.*)$/;

function dedent(lines: readonly string[]): string[] {
  const trimmed = lines.map((line) => line.trimEnd());
  const indents = trimmed
    .filter((line) => line !== '')
    .map((line) => line.length - line.trimStart().length);
  const cut = indents.length === 0 ? 0 : Math.min(...indents);
  return trimmed.map((line) => line.slice(cut));
}

export function diagramSource(text: string): string {
  const lines = dedent(text.replace(/\r\n?/g, '\n').split('\n'));
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === '') start += 1;
  while (end > start && lines[end - 1] === '') end -= 1;
  return lines.slice(start, end).join('\n');
}

export function mermaidFencesOf(markdown: string): string[] {
  const found: string[] = [];
  let open: { marker: string; length: number; mermaid: boolean; body: string[] } | null = null;
  for (const line of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const match = FENCE_LINE.exec(line);
    if (open === null) {
      if (match === null) continue;
      const run = match[2] ?? '';
      const info = (match[3] ?? '').trim();
      if (run[0] === '`' && info.includes('`')) continue;
      open = {
        marker: run[0] ?? '`',
        length: run.length,
        mermaid: info.split(/\s+/)[0] === 'mermaid',
        body: [],
      };
      continue;
    }
    const run = match?.[2] ?? '';
    if (
      match !== null &&
      run[0] === open.marker &&
      run.length >= open.length &&
      (match[3] ?? '').trim() === ''
    ) {
      if (open.mermaid) found.push(diagramSource(open.body.join('\n')));
      open = null;
      continue;
    }
    open.body.push(line);
  }
  if (open?.mermaid) found.push(diagramSource(open.body.join('\n')));
  return found.filter((source) => source !== '');
}

export function replyDiagramFileName(text: string): string {
  const source = diagramSource(text);
  let hash = 0x811c9dc5;
  for (let i = 0; i < source.length; i += 1)
    hash = Math.imul(hash ^ source.charCodeAt(i), 0x01000193);
  return `diagram-${(hash >>> 0).toString(16).padStart(8, '0')}.mmd`;
}
