import {
  type AgentTodoItem,
  ATTACHMENT_KEY_SOURCE,
  attachmentExtOf,
  isImageAttachmentExt,
  MARKDOWN_FENCE_RE,
  workspaceFilePathSchema,
} from '@cairn/shared';
import { Lexer, Marked, type MarkedExtension, type Token, Tokenizer, type Tokens } from 'marked';
import markedCjkFriendly from 'marked-cjk-friendly';
import { ATTACHMENT_LINE } from '../overlay/attachment-paste.js';
import type { DocSegment } from '../types/records.js';
import { citationLabel } from './truncate-middle.js';

export type TableAlign = 'left' | 'center' | 'right' | null;
export type TaskState = AgentTodoItem['state'];
export type TaskItem = {
  state: TaskState;
  segments: DocSegment[];
  blocks: ChatBlock[];
  note?: string;
};
export type ListItem = { checked: boolean | null; blocks: ChatBlock[] };

export type ChatBlock =
  | { kind: 'para'; segments: DocSegment[] }
  | { kind: 'head'; level: number; segments: DocSegment[] }
  | { kind: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { kind: 'tasks'; items: TaskItem[] }
  | { kind: 'quote'; blocks: ChatBlock[] }
  | {
      kind: 'code';
      lang?: string;
      name?: string;
      text: string;
      incomplete?: boolean;
      offset?: number;
    }
  | { kind: 'attachment'; name: string; key: string }
  | { kind: 'image-compare'; items: { name: string; key: string }[] }
  | { kind: 'prototype-entry'; name: string; key: string }
  /** A paragraph of nothing but Markdown images of runner files: each segment carries `workspaceFile.image`. */
  | { kind: 'images'; segments: DocSegment[] }
  | { kind: 'rule' }
  | {
      kind: 'table';
      header: DocSegment[][];
      align: TableAlign[];
      rows: DocSegment[][][];
    };

export interface ChatBubbleGroup {
  bubble: boolean;
  blocks: ChatBlock[];
  spaced: boolean[];
  source: string;
}

const BARE_URL_START = /^(?:(?:ftp|https?):\/\/|www\.)/;
const NON_URL_CHAR = /[^\p{L}\p{N}\p{M}\x21-\x7e]/u;
const ASCII_THEN_NON_ASCII = /[A-Za-z0-9]\P{ASCII}/u;
const STARTS_WITH_NON_ASCII = /^\P{ASCII}/u;

function bareUrlEnd(src: string): number | null {
  const start = BARE_URL_START.exec(src)?.[0].length;
  if (start === undefined) return null;
  const rest = src.slice(start);
  const stop = rest.search(NON_URL_CHAR);
  const end = stop === -1 ? rest.length : stop;
  const candidate = rest.slice(0, end);
  let limit = end;
  const mixed = ASCII_THEN_NON_ASCII.exec(candidate);
  if (mixed !== null) limit = Math.min(limit, mixed.index + 1);
  const hostEnd = candidate.search(/[/?#]/);
  if (
    hostEnd !== -1 &&
    candidate[hostEnd] === '/' &&
    STARTS_WITH_NON_ASCII.test(candidate.slice(hostEnd + 1))
  ) {
    limit = Math.min(limit, hostEnd + 1);
  }
  return start + limit;
}

const cjkBoundedUrls: MarkedExtension = {
  tokenizer: {
    url(src) {
      const end = bareUrlEnd(src);
      if (end === null || end === src.length) return false;
      return Tokenizer.prototype.url.call(this, src.slice(0, end));
    },
  },
};

const md = new Marked({ gfm: true, breaks: true }, markedCjkFriendly(), cjkBoundedUrls);

const MENTION_TARGET = /^(agent|skill|project|machine|todo):([A-Za-z0-9_-]+)$/;
const WEB_TARGET = /^https?:\/\/\S+$/;
const BARE_ATTACHMENT_ID_SOURCE = '[A-Za-z0-9_-]+';
const ATTACHMENT_TARGET = new RegExp(
  `^attachment:((?:${ATTACHMENT_KEY_SOURCE})|(?:${BARE_ATTACHMENT_ID_SOURCE}))$`,
);
const FILE_SCHEME = /^file:/i;
const HOME_PATH = /^~\//;
const UNIX_PATH =
  /^\/(?:Users|home|tmp|private|var|opt|etc|Volumes|Applications|root|srv|mnt|media|usr)\//;
const WINDOWS_PATH = /^[A-Za-z]:[\\/]/;
const RELATIVE_PATH = /^\.{1,2}[\\/]/;
const AGENT_PROGRESS = /^\[([~/])\]\s+/;
const ITEM_MARKER = /^\[[ xX~/]\]\s+/;
const FENCE = MARKDOWN_FENCE_RE;
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const FENCE_TITLE = /(?:^|\s)title=(?:"([^"]*)"|'([^']*)'|([^\s"'`]+))/;
const FILE_NAME =
  /^[A-Za-z0-9_@.~-]+(?:[/\\][A-Za-z0-9_@.~-]+)*\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEP_CELL = /^:?-{1,}:?$/;

type Flags = { strong: boolean; em: boolean; del: boolean };
const PLAIN: Flags = { strong: false, em: false, del: false };

function splitTableCells(line: string): string[] {
  const parts = line.trim().split('|');
  if (parts[0]?.trim() === '') parts.shift();
  if (parts.length > 0 && parts[parts.length - 1]?.trim() === '') parts.pop();
  return parts.map((part) => part.trim());
}

export function expandCollapsedTableLine(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes('||') || !TABLE_ROW.test(trimmed)) return null;
  const expanded = trimmed.replace(/\|\|/g, '|\n|').split('\n');
  const parsed = expanded.map(splitTableCells);
  const sepIdx = parsed.findIndex(
    (cells) => cells.length > 0 && cells.every((cell) => TABLE_SEP_CELL.test(cell)),
  );
  if (sepIdx < 1) return null;
  const cols = parsed[sepIdx]?.length ?? 0;
  if (cols === 0 || !parsed.every((row) => row.length === cols)) return null;
  return expanded;
}

function endsWithBlankLine(raw: string): boolean {
  const tail = raw.slice(raw.trimEnd().length);
  return tail.indexOf('\n') !== tail.lastIndexOf('\n');
}

function normalizeSource(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.replace(/\r\n|\r/g, '\n').split('\n')) {
    if (fence !== null) {
      out.push(line);
      const closeMarker = CLOSING_FENCE.exec(line)?.[1];
      if (
        closeMarker !== undefined &&
        closeMarker[0] === fence[0] &&
        closeMarker.length >= fence.length
      )
        fence = null;
      continue;
    }
    const openMarker = FENCE.exec(line)?.[1];
    if (openMarker !== undefined) {
      fence = openMarker;
      out.push(line);
      continue;
    }
    if (ATTACHMENT_LINE.test(line)) {
      out.push('', line.trim(), '');
      continue;
    }
    out.push(...(expandCollapsedTableLine(line) ?? [line]));
  }
  return out.join('\n');
}

function plainText(tokens: Token[] | undefined): string {
  return (tokens ?? [])
    .map((token) => {
      if (token.type === 'br') return ' ';
      if ('tokens' in token && Array.isArray(token.tokens) && token.tokens.length > 0)
        return plainText(token.tokens);
      return 'text' in token && typeof token.text === 'string' ? token.text : token.raw;
    })
    .join('');
}

function textSegment(text: string, flags: Flags): DocSegment {
  const seg: DocSegment = flags.strong ? { text, style: 'strong' } : { text };
  if (flags.em) seg.em = true;
  if (flags.del) seg.del = true;
  return seg;
}

function withFlags(seg: DocSegment, flags: Flags): DocSegment {
  if (flags.strong) seg.strong = true;
  if (flags.em) seg.em = true;
  if (flags.del) seg.del = true;
  return seg;
}

function localPathOf(target: string): string | null {
  let path: string;
  if (FILE_SCHEME.test(target)) path = target.replace(FILE_SCHEME, '').replace(/^\/{2,}/, '/');
  else if (
    HOME_PATH.test(target) ||
    UNIX_PATH.test(target) ||
    WINDOWS_PATH.test(target) ||
    RELATIVE_PATH.test(target)
  )
    path = target;
  else return null;
  const bare = path.replace(/[?#][\s\S]*$/, '');
  try {
    return decodeURIComponent(bare);
  } catch {
    return bare;
  }
}

function fileNameOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1);
}

function linkSegment(
  target: string,
  label: string,
  raw: string,
  flags: Flags,
  image = false,
): DocSegment {
  const mention = MENTION_TARGET.exec(target);
  if (mention !== null && label !== '')
    return {
      text: label,
      style: 'mention',
      mentionKind: mention[1] as NonNullable<DocSegment['mentionKind']>,
      mentionId: mention[2] ?? '',
    };
  const attachment = ATTACHMENT_TARGET.exec(target);
  if (attachment !== null) {
    const key = attachment[1] ?? '';
    return withFlags(
      {
        text: label !== '' ? label : key.slice(key.lastIndexOf('/') + 1),
        style: 'attachment',
        attachmentKey: key,
      },
      flags,
    );
  }
  const localPath = localPathOf(target);
  if (localPath !== null)
    return withFlags({ text: fileNameOf(localPath) || label || '/', style: 'link' }, flags);
  if (WEB_TARGET.test(target))
    return withFlags(
      {
        text: label === '' || label === target ? citationLabel(target) : label,
        style: 'anchor',
        href: target,
      },
      flags,
    );
  if (target.startsWith('/'))
    return withFlags(
      { text: label !== '' ? label : target, style: 'anchor', href: target, internal: true },
      flags,
    );
  const fileTarget = workspaceFilePathSchema.safeParse(target);
  if (fileTarget.success)
    return {
      ...textSegment(raw, flags),
      workspaceFile: {
        path: fileTarget.data,
        label: label !== '' ? label : target,
        ...(image && isImageAttachmentExt(attachmentExtOf(fileTarget.data))
          ? { image: true as const }
          : {}),
      },
    };
  return textSegment(raw, flags);
}

function collectSegments(tokens: Token[], flags: Flags, out: DocSegment[]): void {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    switch (token.type) {
      case 'strong':
        collectSegments((token as Tokens.Strong).tokens, { ...flags, strong: true }, out);
        break;
      case 'em':
        collectSegments((token as Tokens.Em).tokens, { ...flags, em: true }, out);
        break;
      case 'del':
        collectSegments((token as Tokens.Del).tokens, { ...flags, del: true }, out);
        break;
      case 'codespan':
        out.push({ text: (token as Tokens.Codespan).text, style: 'code' });
        break;
      case 'br':
        out.push({ text: '\n', style: 'break' });
        break;
      case 'link': {
        const link = token as Tokens.Link;
        out.push(linkSegment(link.href, plainText(link.tokens), link.raw, flags));
        break;
      }
      case 'image': {
        const image = token as Tokens.Image;
        out.push(linkSegment(image.href, image.text, image.raw, flags, true));
        break;
      }
      case 'text': {
        const text = token as Tokens.Text;
        if (text.tokens !== undefined && text.tokens.length > 0)
          collectSegments(text.tokens, flags, out);
        else out.push(textSegment(text.text, flags));
        break;
      }
      case 'escape':
        out.push(textSegment((token as Tokens.Escape).text, flags));
        break;
      default:
        out.push(textSegment(token.raw, flags));
    }
  }
}

function mergeText(segments: DocSegment[]): DocSegment[] {
  const out: DocSegment[] = [];
  for (const seg of segments) {
    const last = out.at(-1);
    const plainRun = (s: DocSegment) =>
      (s.style === undefined || s.style === 'strong') &&
      s.href === undefined &&
      s.workspaceFile === undefined;
    if (
      last !== undefined &&
      plainRun(last) &&
      plainRun(seg) &&
      last.style === seg.style &&
      last.em === seg.em &&
      last.del === seg.del
    ) {
      last.text += seg.text;
      continue;
    }
    out.push({ ...seg });
  }
  return out.filter((seg) => seg.text !== '' || seg.style === 'break');
}

function segmentsOf(tokens: Token[] | undefined): DocSegment[] {
  const out: DocSegment[] = [];
  collectSegments(tokens ?? [], PLAIN, out);
  return mergeText(out);
}

export function inlineSegments(text: string): DocSegment[] {
  const segments = segmentsOf(Lexer.lexInline(text, md.defaults));
  return segments.length > 0 ? segments : [{ text }];
}

function attachmentOf(paragraph: Tokens.Paragraph): ChatBlock | null {
  const [only, ...rest] = paragraph.tokens.filter(
    (token) => !(token.type === 'text' && token.raw.trim() === ''),
  );
  if (only === undefined || rest.length > 0 || only.type !== 'image') return null;
  const target = ATTACHMENT_TARGET.exec((only as Tokens.Image).href);
  if (target === null) return null;
  return { kind: 'attachment', name: (only as Tokens.Image).text, key: target[1] ?? '' };
}

function imageAttachmentsOf(paragraph: Tokens.Paragraph): ChatBlock | null {
  const tokens = paragraph.tokens.filter(
    (token) => token.type !== 'br' && !(token.type === 'text' && token.raw.trim() === ''),
  );
  if (tokens.length < 2 || tokens.some((token) => token.type !== 'image')) return null;
  const items: { name: string; key: string }[] = [];
  for (const token of tokens) {
    const image = token as Tokens.Image;
    const target = ATTACHMENT_TARGET.exec(image.href);
    if (target === null) return null;
    const key = target[1] ?? '';
    const ext = attachmentExtOf(key) || attachmentExtOf(image.text);
    if (!isImageAttachmentExt(ext)) return null;
    items.push({ name: image.text, key });
  }
  return { kind: 'image-compare', items };
}

function prototypeEntryOf(paragraph: Tokens.Paragraph): ChatBlock | null {
  const [only, ...rest] = paragraph.tokens.filter(
    (token) => !(token.type === 'text' && token.raw.trim() === ''),
  );
  if (only === undefined || rest.length > 0 || only.type !== 'link') return null;
  const link = only as Tokens.Link;
  const target = ATTACHMENT_TARGET.exec(link.href);
  if (target === null) return null;
  const key = target[1] ?? '';
  const label = plainText(link.tokens).trim();
  const ext = (attachmentExtOf(key) || attachmentExtOf(label)).toLowerCase();
  if (ext !== 'html' && ext !== 'htm') return null;
  return {
    kind: 'prototype-entry',
    name: label !== '' ? label : key.slice(key.lastIndexOf('/') + 1),
    key,
  };
}

/** A paragraph that holds only Markdown images of runner pictures stands as a block, as an attached image does. */
function workspaceImagesOf(paragraph: Tokens.Paragraph): ChatBlock | null {
  const tokens = paragraph.tokens.filter(
    (token) => token.type !== 'br' && !(token.type === 'text' && token.raw.trim() === ''),
  );
  if (tokens.length === 0 || tokens.some((token) => token.type !== 'image')) return null;
  const segments = tokens.map((token) => {
    const image = token as Tokens.Image;
    return linkSegment(image.href, image.text, image.raw, PLAIN, true);
  });
  return segments.every((seg) => seg.workspaceFile?.image === true)
    ? { kind: 'images', segments }
    : null;
}

function itemHead(item: Tokens.ListItem): Token | undefined {
  return item.tokens.find((token) => token.type === 'text' || token.type === 'paragraph');
}

function progressMarker(item: Tokens.ListItem): RegExpExecArray | null {
  return AGENT_PROGRESS.exec(itemHead(item)?.raw ?? '');
}

function agentTaskItem(item: Tokens.ListItem): TaskItem {
  const head = itemHead(item);
  const marker = progressMarker(item);
  const segments = segmentsOf(
    head !== undefined && 'tokens' in head ? (head.tokens as Token[]) : [],
  );
  const first = segments[0];
  if (first !== undefined) first.text = first.text.replace(ITEM_MARKER, '');
  const state: TaskState = marker !== null ? 'doing' : item.checked === true ? 'done' : 'todo';
  const rest = item.tokens.filter((token) => token !== head && token.type !== 'checkbox');
  return { state, segments: segments.filter((seg) => seg.text !== ''), blocks: blocksOf(rest) };
}

function itemBlocks(item: Tokens.ListItem): ChatBlock[] {
  const blocks = blocksOf(item.tokens.filter((t) => t.type !== 'checkbox'));
  const first = blocks[0];
  const lead = first?.kind === 'para' ? first.segments[0] : undefined;
  if (item.task && lead !== undefined) lead.text = lead.text.replace(ITEM_MARKER, '');
  return blocks;
}

interface ListRun {
  tasks: boolean;
  items: Tokens.ListItem[];
  start: number;
}

function listRuns(list: Tokens.List): ListRun[] {
  const runs: ListRun[] = [];
  const base = typeof list.start === 'number' ? list.start : 1;
  list.items.forEach((item, index) => {
    const tasks = item.task || progressMarker(item) !== null;
    const open = runs.at(-1);
    if (open !== undefined && open.tasks === tasks) open.items.push(item);
    else runs.push({ tasks, items: [item], start: base + index });
  });
  return runs;
}

function listBlocks(list: Tokens.List): ChatBlock[] {
  return listRuns(list).map((run) =>
    run.tasks && run.items.some((item) => progressMarker(item) !== null)
      ? { kind: 'tasks', items: run.items.map(agentTaskItem) }
      : {
          kind: 'list',
          ordered: list.ordered,
          start: run.start,
          items: run.items.map((item) => ({
            checked: item.task ? item.checked === true : null,
            blocks: itemBlocks(item),
          })),
        },
  );
}

function blocksOf(tokens: Token[]): ChatBlock[] {
  return tokens.flatMap((token) => blockOf(token));
}

function isUnclosedFence(raw: string): boolean {
  const rawLines = raw.replace(/\n+$/, '').split('\n');
  const firstLine = rawLines[0] ?? '';
  const openMarker = FENCE.exec(firstLine)?.[1];
  if (openMarker === undefined) return false;
  if (rawLines.length <= 1) return true;
  const lastLine = rawLines.at(-1) ?? '';
  const closeMarker = CLOSING_FENCE.exec(lastLine)?.[1];
  return !(
    closeMarker !== undefined &&
    closeMarker[0] === openMarker[0] &&
    closeMarker.length >= openMarker.length
  );
}

function blockOf(token: Token, offset?: number): ChatBlock[] {
  switch (token.type) {
    case 'paragraph':
      return [
        attachmentOf(token as Tokens.Paragraph) ??
          imageAttachmentsOf(token as Tokens.Paragraph) ??
          prototypeEntryOf(token as Tokens.Paragraph) ??
          workspaceImagesOf(token as Tokens.Paragraph) ?? {
            kind: 'para',
            segments: segmentsOf((token as Tokens.Paragraph).tokens),
          },
      ];
    case 'text': {
      const text = token as Tokens.Text;
      return [
        {
          kind: 'para',
          segments: text.tokens !== undefined ? segmentsOf(text.tokens) : [{ text: text.text }],
        },
      ];
    }
    case 'heading':
      return [
        {
          kind: 'head',
          level: (token as Tokens.Heading).depth,
          segments: segmentsOf((token as Tokens.Heading).tokens),
        },
      ];
    case 'code': {
      const code = token as Tokens.Code;
      const opener =
        code.codeBlockStyle === 'indented'
          ? ''
          : (code.raw.split('\n')[0] ?? '').replace(FENCE, '').trim();
      const words = opener.split(/\s+/).filter((word) => word !== '');
      const lang = words[0] ?? '';
      const titled = FENCE_TITLE.exec(opener);
      const bare = words.slice(1).find((word) => FILE_NAME.test(word));
      const name = titled?.[1] ?? titled?.[2] ?? titled?.[3] ?? bare;
      const incomplete = code.codeBlockStyle !== 'indented' && isUnclosedFence(code.raw);
      return [
        {
          kind: 'code',
          ...(lang !== '' ? { lang } : {}),
          ...(name !== undefined && name.trim() !== '' ? { name: name.trim() } : {}),
          text: code.text,
          ...(incomplete ? { incomplete: true } : {}),
          ...(offset !== undefined ? { offset } : {}),
        },
      ];
    }
    case 'blockquote':
      return [{ kind: 'quote', blocks: blocksOf((token as Tokens.Blockquote).tokens) }];
    case 'list':
      return listBlocks(token as Tokens.List);
    case 'table': {
      const table = token as Tokens.Table;
      return [
        {
          kind: 'table',
          header: table.header.map((cell) => segmentsOf(cell.tokens)),
          align: table.align,
          rows: table.rows.map((row) => row.map((cell) => segmentsOf(cell.tokens))),
        },
      ];
    }
    case 'hr':
      return [{ kind: 'rule' }];
    case 'space':
    case 'def':
      return [];
    case 'html':
      return [{ kind: 'para', segments: [{ text: token.raw.trim() }] }];
    default:
      return [{ kind: 'para', segments: [{ text: token.raw }] }];
  }
}

interface TopBlock {
  block: ChatBlock;
  spaced: boolean;
  source: string;
}

interface TopToken {
  start: number;
  end: number;
  spacedBefore: boolean;
  tops: TopBlock[];
}

interface LexedTops {
  tokens: TopToken[];
  hasLinkDefs: boolean;
}

function lexTops(normalized: string, from: number, spacedBefore: boolean): LexedTops {
  const tokens: TopToken[] = [];
  let spaced = spacedBefore;
  const src = normalized.slice(from);
  const lexed = md.lexer(src);
  let offset = 0;
  for (const token of lexed) {
    const found = src.indexOf(token.raw, offset);
    const tokenOffset = found === -1 ? offset : found;
    offset = tokenOffset + token.raw.length;
    if (token.type === 'space') {
      spaced = true;
      continue;
    }
    const start = from + tokenOffset;
    const blocks = blockOf(token, start);
    const runSources =
      token.type === 'list' && blocks.length > 1
        ? listRuns(token as Tokens.List).map((run) =>
            run.items.map((item) => item.raw.trim()).join('\n'),
          )
        : null;
    tokens.push({
      start,
      end: start + token.raw.length,
      spacedBefore: spaced,
      tops: blocks.map((block, n) => ({
        block,
        spaced: spaced && n === 0,
        source: runSources?.[n] ?? token.raw.trim(),
      })),
    });
    spaced = endsWithBlankLine(token.raw);
  }
  return { tokens, hasLinkDefs: Object.keys(lexed.links).length > 0 };
}

function topBlocks(text: string): TopBlock[] {
  return lexTops(normalizeSource(text), 0, false).tokens.flatMap((token) => token.tops);
}

const MARKDOWN_CACHE_MAX_ENTRIES = 256;
const MARKDOWN_CACHE_MAX_CHARS = 100_000;
const UNBUBBLED_BLOCK_HINT =
  /```|~~~|\||!\[|\[[~/]\]|attachment:|(?:^|[\r\n])(?: {4}|\t|[ \t]*[-*_][ \t]*[-*_][ \t]*[-*_])/;

const parsedBlocksCache = new Map<string, ChatBlock[]>();
const bubbleGroupsCache = new Map<string, ChatBubbleGroup[]>();

function readCache<T>(cache: Map<string, T>, key: string): T | undefined {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function writeCache<T>(cache: Map<string, T>, key: string, value: T): T {
  if (key.length > MARKDOWN_CACHE_MAX_CHARS) return value;
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MARKDOWN_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return value;
}

export function mayContainUnbubbledBlock(text: string): boolean {
  return UNBUBBLED_BLOCK_HINT.test(text);
}

export function parseChatMarkdown(text: string): ChatBlock[] {
  const cached = readCache(parsedBlocksCache, text);
  if (cached !== undefined) return cached;
  return writeCache(
    parsedBlocksCache,
    text,
    topBlocks(text).map((top) => top.block),
  );
}

const UNBUBBLED = new Set<ChatBlock['kind']>([
  'code',
  'table',
  'attachment',
  'image-compare',
  'prototype-entry',
  'images',
  'tasks',
  'rule',
]);

function groupTops(tops: readonly TopBlock[]): ChatBubbleGroup[] {
  const groups: ChatBubbleGroup[] = [];
  for (const { block, spaced, source } of tops) {
    const bubble = !UNBUBBLED.has(block.kind);
    const open = groups.at(-1);
    if (open !== undefined && bubble && open.bubble) {
      open.blocks.push(block);
      open.spaced.push(spaced);
      open.source = `${open.source}\n${source}`;
      continue;
    }
    groups.push({ bubble, blocks: [block], spaced: [false], source });
  }
  return groups;
}

export function chatBubbleGroups(text: string): ChatBubbleGroup[] {
  const cached = readCache(bubbleGroupsCache, text);
  if (cached !== undefined) return cached;
  return writeCache(bubbleGroupsCache, text, groupTops(topBlocks(text)));
}

interface StreamingParse {
  normalized: string;
  lexed: LexedTops;
  groups: ChatBubbleGroup[];
}

const STREAMING_PARSES_KEPT = 4;
const streamingParses: StreamingParse[] = [];

function resumableParse(normalized: string): StreamingParse | null {
  let best: StreamingParse | null = null;
  for (const parse of streamingParses) {
    if (parse.lexed.hasLinkDefs || !normalized.startsWith(parse.normalized)) continue;
    if (best === null || parse.normalized.length > best.normalized.length) best = parse;
  }
  return best;
}

function relex(normalized: string, previous: StreamingParse | null): LexedTops {
  const kept = previous?.lexed.tokens ?? [];
  const resumeAt = kept.length - 2;
  const resume = kept[resumeAt];
  if (previous === null || resume === undefined) return lexTops(normalized, 0, false);
  const tail = lexTops(normalized, resume.start, resume.spacedBefore);
  if (tail.hasLinkDefs) return lexTops(normalized, 0, false);
  const [first, ...rest] = tail.tokens;
  const unchanged =
    first !== undefined &&
    first.start === resume.start &&
    first.end === resume.end &&
    first.end <= previous.normalized.length;
  return {
    tokens: [...kept.slice(0, resumeAt), ...(unchanged ? [resume, ...rest] : tail.tokens)],
    hasLinkDefs: tail.hasLinkDefs,
  };
}

export function streamingBubbleGroups(text: string): ChatBubbleGroup[] {
  const normalized = normalizeSource(text);
  const previous = resumableParse(normalized);
  if (previous !== null && previous.normalized === normalized) return previous.groups;
  const lexed = relex(normalized, previous);
  const parse: StreamingParse = {
    normalized,
    lexed,
    groups: groupTops(lexed.tokens.flatMap((token) => token.tops)),
  };
  if (previous !== null) streamingParses.splice(streamingParses.indexOf(previous), 1);
  streamingParses.push(parse);
  if (streamingParses.length > STREAMING_PARSES_KEPT) streamingParses.shift();
  return parse.groups;
}

const QUOTE_TASK_NUMBER_LABEL = /^#\d+$/;
const QUOTE_TASK_NUMBER_RE = /#(\d+)/g;
const QUOTE_TITLE_WRAP: Record<string, string> = { '「': '」', '“': '”', '"': '"', '《': '》' };

export type TodoTitleLookup = ReadonlyMap<string, { seq?: number; title?: string }>;

function normalizeQuoteText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function expandTaskSeqText(text: string, todoTitles?: TodoTitleLookup | null): string {
  if (todoTitles == null || todoTitles.size === 0 || !text.includes('#')) return text;
  const bySeq = new Map<number, string>();
  for (const entry of todoTitles.values()) {
    if (entry.seq !== undefined && entry.title !== undefined && entry.title !== '') {
      bySeq.set(entry.seq, entry.title);
    }
  }
  if (bySeq.size === 0) return text;
  let out = '';
  let cursor = 0;
  for (const match of text.matchAll(QUOTE_TASK_NUMBER_RE)) {
    const at = match.index;
    if (at < cursor) continue;
    const title = bySeq.get(Number(match[1]));
    if (title === undefined) continue;
    let end = at + match[0].length;
    const tail = text.slice(end);
    const lead = /^\s*/.exec(tail)?.[0].length ?? 0;
    const open = tail[lead] ?? '';
    const close = QUOTE_TITLE_WRAP[open];
    const start = close === undefined ? lead : lead + 1;
    if (tail.startsWith(title, start)) {
      const titleEnd = start + title.length;
      if (close === undefined) end += titleEnd;
      else if (tail[titleEnd] === close) end += titleEnd + 1;
    }
    out += `${text.slice(cursor, at)}${title}`;
    cursor = end;
  }
  return cursor === 0 ? text : `${out}${text.slice(cursor)}`;
}

function segmentsPlainText(
  segments: readonly DocSegment[],
  todoTitles?: TodoTitleLookup | null,
): string {
  let out = '';
  for (const seg of segments) {
    if (seg.style === 'break') {
      out += ' ';
      continue;
    }
    if (seg.style === 'mention' && seg.mentionKind === 'todo' && seg.mentionId != null) {
      const resolved =
        seg.text === '' || QUOTE_TASK_NUMBER_LABEL.test(seg.text)
          ? (todoTitles?.get(seg.mentionId)?.title ?? seg.text)
          : seg.text;
      out += resolved;
      continue;
    }
    out += expandTaskSeqText(seg.text, todoTitles);
  }
  return out;
}

function blocksPlainText(
  blocks: readonly ChatBlock[],
  todoTitles?: TodoTitleLookup | null,
): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.kind) {
      case 'para':
      case 'head':
        parts.push(segmentsPlainText(block.segments, todoTitles));
        break;
      case 'list':
        for (const item of block.items) parts.push(blocksPlainText(item.blocks, todoTitles));
        break;
      case 'quote':
        parts.push(blocksPlainText(block.blocks, todoTitles));
        break;
      case 'tasks':
        for (const item of block.items) {
          parts.push(segmentsPlainText(item.segments, todoTitles));
          if (item.note !== undefined) parts.push(item.note);
          if (item.blocks.length > 0) parts.push(blocksPlainText(item.blocks, todoTitles));
        }
        break;
      case 'table':
        for (const row of [block.header, ...block.rows]) {
          for (const cell of row) parts.push(segmentsPlainText(cell, todoTitles));
        }
        break;
      case 'code':
        parts.push(block.text);
        break;
      default:
        break;
    }
  }
  return parts.join(' ');
}

export function chatBubbleGroupText(
  group: ChatBubbleGroup,
  todoTitles?: TodoTitleLookup | null,
): string {
  return normalizeQuoteText(blocksPlainText(group.blocks, todoTitles));
}

export function chatBubbleGroupMatchesQuote(
  group: ChatBubbleGroup,
  quote: string,
  todoTitles?: TodoTitleLookup | null,
): boolean {
  const normQuote = normalizeQuoteText(quote);
  if (normQuote === '') return false;
  if (group.source.includes(quote) || quote.includes(group.source)) return true;
  const plain = chatBubbleGroupText(group, todoTitles);
  if (plain === '') return false;
  if (plain.includes(normQuote) || normQuote.includes(plain)) return true;
  for (const rawLine of quote.split(/\r?\n+/)) {
    const line = normalizeQuoteText(rawLine);
    if (line.length >= 2 && plain.includes(line)) return true;
  }
  return false;
}
