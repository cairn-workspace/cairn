import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { todo } from '../../db/schema.js';
import { taskLink } from './helpers.js';

export interface CoordinatorTaskLinkCandidate {
  readonly id: string;
  readonly title: string;
  readonly archived?: boolean;
  readonly projectId?: string | null;
}

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const ASCII_WORD_CHAR = /[A-Za-z0-9_]/;
const ASCII_BOUNDARY_BLOCKER = /[A-Za-z0-9_-]/;
const FENCE_OPEN = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const HTML_TAG_AT =
  /<(?:https?:\/\/[^\s<>]+|\/[A-Za-z][A-Za-z0-9-]*\s*|[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s"'=<>`\n]+))?)*\s*\/?)>/y;
const BARE_URL_AT = /https?:\/\/[\x21-\x27\x2a-\x3b\x3d\x3f-\x7e]+/y;
const BARE_TODO_AT = /todo:([A-Za-z0-9_-]+)/y;
const BARE_TODO_BEFORE_BLOCKER = /[A-Za-z0-9_/:.-]/;

const DELIMITER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['**「', '」**'],
  ['「**', '**」'],
  ['**“', '”**'],
  ['“**', '**”'],
  ['**"', '"**'],
  ['"**', '**"'],
  ['**《', '》**'],
  ['《**', '**》'],
  ['**', '**'],
  ['「', '」'],
  ['“', '”'],
  ['"', '"'],
  ['《', '》'],
];

function cleanTitle(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ').trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isDistinctiveBareTitle(title: string): boolean {
  if (CJK_CHAR.test(title)) return [...title].length >= 4;
  return title.length >= 8;
}

function bareBoundaryOk(src: string, start: number, end: number): boolean {
  const first = src[start] ?? '';
  const last = src[end - 1] ?? '';
  const before = start > 0 ? (src[start - 1] ?? '') : '';
  const after = end < src.length ? (src[end] ?? '') : '';
  if (ASCII_WORD_CHAR.test(first) && ASCII_BOUNDARY_BLOCKER.test(before)) return false;
  if (ASCII_WORD_CHAR.test(last) && ASCII_BOUNDARY_BLOCKER.test(after)) return false;
  return true;
}

function resolveUniqueCandidates(
  candidates: readonly CoordinatorTaskLinkCandidate[],
  scopeProjectId?: string | null,
): {
  readonly unique: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  readonly byId: ReadonlyMap<string, { readonly id: string; readonly title: string }>;
} {
  const byId = new Map<string, { readonly id: string; readonly title: string }>();
  const grouped = new Map<string, CoordinatorTaskLinkCandidate[]>();
  for (const candidate of candidates) {
    const title = cleanTitle(candidate.title);
    if (title === '') continue;
    byId.set(candidate.id, { id: candidate.id, title });
    const list = grouped.get(title) ?? [];
    list.push({ ...candidate, title });
    grouped.set(title, list);
  }
  const unique: Array<{ readonly id: string; readonly title: string }> = [];
  for (const [title, list] of grouped) {
    const active = list.filter((entry) => entry.archived !== true);
    const tier = active.length > 0 ? active : list;
    const scoped =
      tier.length > 1 && scopeProjectId != null
        ? tier.filter((entry) => entry.projectId === scopeProjectId)
        : tier;
    const chosen = scoped.length === 1 ? scoped[0] : tier.length === 1 ? tier[0] : undefined;
    if (chosen !== undefined) unique.push({ id: chosen.id, title });
  }
  unique.sort((a, b) => b.title.length - a.title.length);
  return { unique, byId };
}

function matchCodeSpanEnd(src: string, start: number): number | null {
  let ticks = 0;
  while (src[start + ticks] === '`') ticks += 1;
  if (ticks === 0) return null;
  let pos = start + ticks;
  while (pos < src.length) {
    const next = src.indexOf('`', pos);
    if (next === -1) return null;
    let run = 0;
    while (src[next + run] === '`') run += 1;
    if (run === ticks) return next + run;
    pos = next + run;
  }
  return null;
}

function matchMarkdownLink(
  src: string,
  start: number,
): {
  readonly end: number;
  readonly image: boolean;
  readonly label: string;
  readonly target: string;
} | null {
  const image = src[start] === '!';
  const openBracket = image ? start + 1 : start;
  if (src[openBracket] !== '[') return null;
  let pos = openBracket + 1;
  let depth = 1;
  while (pos < src.length) {
    const ch = src[pos];
    if (ch === '\n' || ch === '\r') return null;
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) break;
    }
    pos += 1;
  }
  if (depth !== 0 || src[pos + 1] !== '(') return null;
  const label = src.slice(openBracket + 1, pos);
  let targetPos = pos + 2;
  let parenDepth = 1;
  while (targetPos < src.length) {
    const ch = src[targetPos];
    if (ch === '\n' || ch === '\r') return null;
    if (ch === '\\') {
      targetPos += 2;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) break;
    }
    targetPos += 1;
  }
  if (parenDepth !== 0) return null;
  return {
    end: targetPos + 1,
    image,
    label,
    target: src.slice(pos + 2, targetPos),
  };
}

interface CompiledProseMatcher {
  readonly regex: RegExp;
  readonly replacements: ReadonlyMap<string, { readonly link: string; readonly bare: boolean }>;
}

function compileProseMatcher(
  present: ReadonlyArray<{ readonly id: string; readonly title: string }>,
): CompiledProseMatcher | null {
  const patterns: string[] = [];
  const replacements = new Map<string, { readonly link: string; readonly bare: boolean }>();
  for (const item of present) {
    const link = taskLink(item.id, item.title);
    if (item.title.length >= 2) {
      for (const [open, close] of DELIMITER_PAIRS) {
        const literal = `${open}${item.title}${close}`;
        if (!replacements.has(literal)) {
          replacements.set(literal, { link, bare: false });
          patterns.push(escapeRegExp(literal));
        }
      }
    }
    if (isDistinctiveBareTitle(item.title) && !replacements.has(item.title)) {
      replacements.set(item.title, { link, bare: true });
      patterns.push(escapeRegExp(item.title));
    }
  }
  if (patterns.length === 0) return null;
  return { regex: new RegExp(patterns.join('|'), 'g'), replacements };
}

function rewriteProseSlice(slice: string, matcher: CompiledProseMatcher | null): string {
  if (matcher === null || slice === '') return slice;
  let out = '';
  let cursor = 0;
  matcher.regex.lastIndex = 0;
  for (;;) {
    const hit = matcher.regex.exec(slice);
    if (hit === null) break;
    const matched = hit[0];
    const start = hit.index;
    const end = start + matched.length;
    const entry = matcher.replacements.get(matched);
    if (entry === undefined || (entry.bare && !bareBoundaryOk(slice, start, end))) {
      matcher.regex.lastIndex = start + 1;
      continue;
    }
    out += slice.slice(cursor, start) + entry.link;
    cursor = end;
  }
  return cursor === 0 ? slice : out + slice.slice(cursor);
}

function rewriteNonFencedChunk(
  chunk: string,
  byId: ReadonlyMap<string, { readonly id: string; readonly title: string }>,
  matcher: CompiledProseMatcher | null,
): string {
  let out = '';
  let proseStart = 0;
  let pos = 0;
  const flushProse = (until: number) => {
    if (until > proseStart) out += rewriteProseSlice(chunk.slice(proseStart, until), matcher);
  };
  while (pos < chunk.length) {
    const ch = chunk[pos];
    if (ch === '`') {
      const end = matchCodeSpanEnd(chunk, pos);
      if (end !== null) {
        flushProse(pos);
        out += chunk.slice(pos, end);
        pos = end;
        proseStart = end;
        continue;
      }
      while (chunk[pos] === '`') pos += 1;
      continue;
    } else if (ch === '!' || ch === '[') {
      const link = matchMarkdownLink(chunk, pos);
      if (link !== null) {
        flushProse(pos);
        if (!link.image && link.label.trim() !== '' && byId.has(link.target)) {
          out += `[${link.label}](todo:${link.target})`;
        } else {
          out += chunk.slice(pos, link.end);
        }
        pos = link.end;
        proseStart = link.end;
        continue;
      }
    } else if (ch === '<') {
      const before = pos > 0 ? (chunk[pos - 1] ?? '') : '';
      if (!ASCII_WORD_CHAR.test(before)) {
        HTML_TAG_AT.lastIndex = pos;
        const tag = HTML_TAG_AT.exec(chunk);
        if (tag !== null) {
          flushProse(pos);
          out += tag[0];
          pos += tag[0].length;
          proseStart = pos;
          continue;
        }
      }
    } else if (
      ch === 'h' &&
      (chunk.startsWith('https://', pos) || chunk.startsWith('http://', pos))
    ) {
      BARE_URL_AT.lastIndex = pos;
      const url = BARE_URL_AT.exec(chunk);
      if (url !== null) {
        flushProse(pos);
        out += url[0];
        pos += url[0].length;
        proseStart = pos;
        continue;
      }
    } else if (
      ch === 't' &&
      chunk.startsWith('todo:', pos) &&
      (pos === 0 || !BARE_TODO_BEFORE_BLOCKER.test(chunk[pos - 1] ?? ''))
    ) {
      BARE_TODO_AT.lastIndex = pos;
      const bareTodo = BARE_TODO_AT.exec(chunk);
      const todoId = bareTodo?.[1];
      const known = todoId !== undefined ? byId.get(todoId) : undefined;
      if (bareTodo !== null && known !== undefined) {
        flushProse(pos);
        out += taskLink(known.id, known.title);
        pos += bareTodo[0].length;
        proseStart = pos;
        continue;
      }
    }
    pos += 1;
  }
  flushProse(chunk.length);
  return out;
}

export function normalizeCoordinatorTaskLinks(
  text: string,
  candidates: readonly CoordinatorTaskLinkCandidate[],
  scopeProjectId?: string | null,
): string {
  if (text.trim() === '' || candidates.length === 0) return text;
  const { unique, byId } = resolveUniqueCandidates(candidates, scopeProjectId);
  if (byId.size === 0) return text;
  const present = unique.filter((item) => text.includes(item.title));
  const hasRawIdLink = [...byId.keys()].some((id) => text.includes(`](${id})`));
  const hasBareTodoRef =
    text.includes('todo:') && [...byId.keys()].some((id) => text.includes(`todo:${id}`));
  if (present.length === 0 && !hasRawIdLink && !hasBareTodoRef) return text;

  const matcher = compileProseMatcher(present);
  const parts = text.split(/(\r?\n)/);
  let out = '';
  let proseLines = '';
  let fence: string | null = null;
  const flushChunk = () => {
    if (proseLines !== '') {
      out += rewriteNonFencedChunk(proseLines, byId, matcher);
      proseLines = '';
    }
  };
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i] ?? '';
    const nl = parts[i + 1] ?? '';
    if (fence !== null) {
      out += line + nl;
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close !== undefined && close[0] === fence[0] && close.length >= fence.length) {
        fence = null;
      }
      continue;
    }
    const open = FENCE_OPEN.exec(line)?.[1];
    if (open !== undefined) {
      flushChunk();
      fence = open;
      out += line + nl;
      continue;
    }
    proseLines += line + nl;
  }
  flushChunk();
  return out;
}

export function normalizeTeamCoordinatorTaskLinks(
  db: Db,
  teamId: string,
  text: string,
  scopeProjectId?: string | null,
): string {
  if (text.trim() === '') return text;
  const rows = db
    .select({
      id: todo.id,
      title: todo.title,
      archivedAt: todo.archivedAt,
      projectId: todo.projectId,
    })
    .from(todo)
    .where(eq(todo.teamId, teamId))
    .all();
  if (rows.length === 0) return text;
  return normalizeCoordinatorTaskLinks(
    text,
    rows.map((row) => ({
      id: row.id,
      title: row.title,
      archived: row.archivedAt !== null,
      projectId: row.projectId,
    })),
    scopeProjectId,
  );
}
