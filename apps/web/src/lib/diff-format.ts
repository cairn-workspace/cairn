import { type DiffGlance, type DocumentDiffFile, type GlanceLine, glanceOf } from '@cairn/shared';
import { parsePatch } from 'diff';
import type { DiffFile, DiffHunk, DiffLine } from '../fixtures/records.js';

/** Shared line background + left-accent skin for unified and split diff rows. */
export const DIFF_LINE_SKIN = {
  add: 'bg-(--diff-add-bg) shadow-[inset_2px_0_0_var(--diff-add-fg)]',
  del: 'bg-(--diff-del-bg) shadow-[inset_2px_0_0_var(--destructive)]',
  context: '',
} as const;

/** Shared line-number gutter styling for diff rows. */
export const DIFF_GUTTER_CLS =
  'w-8 flex-none pr-2 text-right tabular-nums text-content-secondary select-none';

/** Return the display prefix glyph (`+`, `−`, or empty) for a diff line kind. */
export function diffLineGlyph(kind: 'add' | 'del' | 'remove' | 'context'): string {
  if (kind === 'add') return '+';
  if (kind === 'del' || kind === 'remove') return '−';
  return '';
}

/** Format a standard unified diff hunk header. */
export function formatHunkHeader(
  oldStart: number | string,
  oldLines: number,
  newStart: number | string,
  newLines: number,
  context = '',
): string {
  return `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@${context}`;
}

const stripPrefix = (name: string | undefined) => (name ?? '').replace(/^[ab]\//, '');

const HUNK_HEAD = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

const endsHunk = (line: string, next: string | undefined) =>
  line.startsWith('@@') ||
  line.startsWith('diff ') ||
  (line.startsWith('--- ') && next?.startsWith('+++ ') === true);

function recountHunks(text: string): string {
  const lines = text.replace(/(?<!\n)\n+$/, '').split('\n');
  return lines
    .map((line, at) => {
      const head = HUNK_HEAD.exec(line);
      if (head === null) return line;
      let old = 0;
      let next = 0;
      for (let i = at + 1; i < lines.length && !endsHunk(lines[i] ?? '', lines[i + 1]); i++) {
        const mark = (lines[i] ?? '')[0];
        if (mark === '-') old++;
        else if (mark === '+') next++;
        else if (mark === ' ' || mark === undefined) {
          old++;
          next++;
        }
      }
      return formatHunkHeader(head[1] ?? 1, old, head[2] ?? 1, next, head[3] ?? '');
    })
    .join('\n');
}

function parseFenceDiffFiles(text: string): DocumentDiffFile[] {
  let patches: ReturnType<typeof parsePatch>;
  try {
    patches = parsePatch(recountHunks(text));
  } catch {
    return [];
  }
  return patches.flatMap((patch) => {
    const path =
      stripPrefix(patch.newFileName) === '/dev/null' || stripPrefix(patch.newFileName) === ''
        ? stripPrefix(patch.oldFileName)
        : stripPrefix(patch.newFileName);
    if (path === '' || path === '/dev/null' || patch.hunks.length === 0) return [];
    const lines = patch.hunks.flatMap((hunk) => hunk.lines);
    return [
      {
        path,
        additions: lines.filter((line) => line.startsWith('+')).length,
        deletions: lines.filter((line) => line.startsWith('-')).length,
        hunks: patch.hunks.map((hunk) => ({
          header: formatHunkHeader(hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines),
          lines: hunk.lines.filter((line) => !line.startsWith('\\')),
        })),
      },
    ];
  });
}

/** Parse a unified diff fence into condensed `DiffGlance` blocks. */
export function fenceGlances(text: string): DiffGlance[] {
  return parseFenceDiffFiles(text).flatMap((file) => {
    const glance = glanceOf([file]);
    return glance === null ? [] : [glance];
  });
}

/** Convert a slice of `GlanceLine` entries into a `DiffFile` for `DiffFileBody`. */
export function glanceDiffFile(path: string, glanceLines: GlanceLine[]): DiffFile {
  const hunks: DiffHunk[] = [];
  let lines: DiffLine[] = [];
  const close = () => {
    if (lines.length === 0) return;
    const first = lines[0];
    const oldStart = first?.oldNo ?? first?.newNo ?? 1;
    const newStart = first?.newNo ?? first?.oldNo ?? 1;
    const oldLength = lines.filter((line) => line.kind !== 'add').length;
    const newLength = lines.filter((line) => line.kind !== 'del').length;
    hunks.push({ header: formatHunkHeader(oldStart, oldLength, newStart, newLength), lines });
    lines = [];
  };
  for (const line of glanceLines) {
    if (line.kind === 'gap' || line.kind === 'note') {
      close();
      continue;
    }
    lines.push({
      kind: line.kind,
      text: line.text,
      ...(line.old === undefined ? {} : { oldNo: line.old }),
      ...(line.new === undefined ? {} : { newNo: line.new }),
    });
  }
  close();
  const added = glanceLines.filter((line) => line.kind === 'add').length;
  const removed = glanceLines.filter((line) => line.kind === 'del').length;
  return { path, added, removed, hunks };
}
