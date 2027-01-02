import { type Bounds, batch, signal, untracked, type ViewRef } from "nsh";
import type { TextViewBlock, TextViewDocument, TextViewInline } from "nsh/base";
import type { FindRange } from "./conversation-find";

/** A text of a conversation that can go on showing what was selected in it. */
export interface HeldText {
  plain: () => string;
  view: () => ViewRef | undefined;
}

export interface SelectedText {
  text: string;
  start?: number;
  pageBounds?: Bounds;
}

const texts = new Set<HeldText>();
const held = signal<ReadonlyMap<HeldText, FindRange>>(new Map());
const preview = signal<ReadonlyMap<HeldText, FindRange>>(new Map());
let previewSeq = 0;

export function registerHeldText(text: HeldText): () => void {
  texts.add(text);
  return () => {
    texts.delete(text);
  };
}

export const heldRangeOf = (text: HeldText): FindRange | null =>
  (preview().size > 0 ? preview() : held()).get(text) ?? null;

const LIST_MARKER = /^[ \t]*(?:[•◦▪‣☐☑]|\d+[.)])[ \t]+/;

/** The text without white space, and where each of its units stands in the original. */
function squeeze(text: string): { text: string; at: number[] } {
  const at: number[] = [];
  let out = "";
  let lineStart = true;
  for (let i = 0; i < text.length; ) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") {
      lineStart = true;
      i += 1;
      continue;
    }
    if (lineStart) {
      const match = LIST_MARKER.exec(text.slice(i));
      if (match) {
        i += match[0].length;
        lineStart = false;
        continue;
      }
    }
    if (/\s/.test(ch) || ch === "\uFFFC") {
      i += 1;
      continue;
    }
    lineStart = false;
    out += ch;
    at.push(i);
    i += 1;
  }
  return { text: out, at };
}

function closestIndex(haystack: string, needle: string, target: number): number {
  let best = -1;
  for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + 1)) {
    if (best < 0 || Math.abs(i - target) < Math.abs(best - target)) best = i;
  }
  return best;
}

/**
 * Where the selected words stand in one text. A selection can begin before this text or go on after
 * it, and a copy puts other line breaks between blocks than the text has, so white space is ignored.
 * `near` (0 to 1) tells equal words apart when `start` does not.
 */
export function selectedRange(plain: string, selected: string, start?: number, near = 0): FindRange | null {
  if (start !== undefined && selected.length > 0 && plain.startsWith(selected, start)) {
    return { start, end: start + selected.length };
  }
  const own = squeeze(plain);
  const words = squeeze(selected).text;
  if (own.text.length === 0 || words.length === 0) return null;
  const range = (from: number, length: number) => ({ start: own.at[from]!, end: own.at[from + length - 1]! + 1 });
  const target = near * own.text.length;
  const best = closestIndex(own.text, words, target);
  if (best >= 0) return range(best, words.length);
  if (words.includes(own.text)) return range(0, own.text.length);

  const lines = selected
    .split(/\r?\n/)
    .map((line) => squeeze(line).text)
    .filter((line) => line.length > 0);
  if (lines.length >= 2) {
    let firstLineIdx = -1;
    let firstAt = -1;
    for (let li = 0; li < lines.length; li += 1) {
      const idx = closestIndex(own.text, lines[li]!, target);
      if (idx >= 0) {
        firstLineIdx = li;
        firstAt = idx;
        break;
      }
    }
    if (firstAt >= 0) {
      let lastLineIdx = firstLineIdx;
      let lastEnd = firstAt + lines[firstLineIdx]!.length;
      for (let li = lines.length - 1; li > firstLineIdx; li -= 1) {
        const idx = own.text.lastIndexOf(lines[li]!);
        if (idx >= firstAt) {
          lastLineIdx = li;
          lastEnd = idx + lines[li]!.length;
          break;
        }
      }
      if (lastLineIdx > firstLineIdx) {
        const from = firstLineIdx > 0 && firstAt === 0 ? 0 : firstAt;
        const to = lastLineIdx < lines.length - 1 && lastEnd === own.text.length ? own.text.length : lastEnd;
        return range(from, to - from);
      }
    }
  }

  for (let length = Math.min(own.text.length, words.length) - 1; length > 0; length -= 1) {
    if (own.text.endsWith(words.slice(0, length))) return range(own.text.length - length, length);
    if (own.text.startsWith(words.slice(-length))) return range(0, length);
  }

  if (words.length >= 16) {
    const anchor = Math.min(20, Math.floor(words.length / 2));
    const head = words.slice(0, anchor);
    const tail = words.slice(-anchor);
    const headAt = closestIndex(own.text, head, target);
    if (headAt >= 0) {
      const tailAt = own.text.indexOf(tail, headAt);
      if (tailAt >= headAt) return range(headAt, tailAt + tail.length - headAt);
    }
  }
  return null;
}

async function resolveSelected(selection: SelectedText): Promise<Map<HeldText, FindRange>> {
  const found = new Map<HeldText, FindRange>();
  const area = selection.pageBounds;
  if (area) {
    await Promise.all(
      [...texts].map(async (text) => {
        const box = await text.view()?.measure();
        if (!box) return;
        const top = box.pagePosition.y;
        const left = box.pagePosition.x;
        const { width, height } = box.bounds.size;
        const apart =
          area.origin.y >= top + height ||
          area.origin.y + area.size.height <= top ||
          area.origin.x >= left + width ||
          area.origin.x + area.size.width <= left;
        if (apart) return;
        const near = height > 0 ? Math.max(0, area.origin.y - top) / height : 0;
        const range = selectedRange(text.plain(), selection.text, selection.start, near);
        if (range) found.set(text, range);
      }),
    );
  }
  if (found.size === 0 && (!area || selection.text.length >= 16)) {
    for (const text of texts) {
      const range = selectedRange(text.plain(), selection.text, selection.start, 0);
      if (range) found.set(text, range);
    }
  }
  return found;
}

export async function previewSelected(selection: SelectedText): Promise<void> {
  const run = ++previewSeq;
  const found = await resolveSelected(selection);
  if (run !== previewSeq) return;
  preview.set(found);
}

export function clearPreview(): void {
  previewSeq += 1;
  if (untracked(preview).size > 0) preview.set(new Map());
}

/**
 * macOS clears a selection when an input takes the keyboard. This finds the texts under the selection
 * while it still shows; `show` then marks the same words until `release`.
 */
export async function findSelected(selection: SelectedText): Promise<{ show: () => void; release: () => void }> {
  const found = await resolveSelected(selection);
  return {
    show: () =>
      batch(() => {
        previewSeq += 1;
        preview.set(new Map());
        held.set(found);
      }),
    release: () => {
      if (untracked(held) === found) batch(() => held.set(new Map()));
    },
  };
}

export function markSelectedDocument(
  doc: TextViewDocument,
  plain: string,
  range: FindRange,
  mentionNodeName: string,
): TextViewDocument {
  let cursor = 0;

  const locate = (chunk: string): { from: number; to: number } | null => {
    if (chunk.length === 0) return null;
    const idx = plain.indexOf(chunk, cursor);
    if (idx < 0) return null;
    cursor = idx + chunk.length;
    return { from: idx, to: cursor };
  };

  const walkInlines = (inlines: TextViewInline[]): TextViewInline[] => {
    const out: TextViewInline[] = [];
    for (const inline of inlines) {
      switch (inline.type) {
        case "text":
        case "keyboard":
          locate(inline.text);
          out.push(inline);
          break;
        case "math":
          locate(inline.tex);
          out.push(inline);
          break;
        case "break":
          locate("\n");
          out.push(inline);
          break;
        case "code": {
          const span = locate(inline.code);
          if (!span) {
            out.push(inline);
            break;
          }
          const ovStart = Math.max(span.from, range.start);
          const ovEnd = Math.min(span.to, range.end);
          if (ovStart >= ovEnd) {
            out.push(inline);
            break;
          }
          const before = inline.code.slice(0, ovStart - span.from);
          const middle = inline.code.slice(ovStart - span.from, ovEnd - span.from);
          const after = inline.code.slice(ovEnd - span.from);
          if (before.length > 0) out.push({ type: "code", code: before });
          out.push({ type: "textStyle", content: [{ type: "text", text: middle }] });
          if (after.length > 0) out.push({ type: "code", code: after });
          break;
        }
        case "custom": {
          const label = inline.text ?? "";
          const span = label.length > 0 ? locate(label) : null;
          if (
            inline.name === mentionNodeName &&
            span &&
            Math.max(span.from, range.start) < Math.min(span.to, range.end) &&
            inline.data &&
            typeof inline.data === "object"
          ) {
            out.push({
              ...inline,
              data: { ...(inline.data as Record<string, unknown>), highlighted: true },
            });
          } else {
            out.push(inline);
          }
          break;
        }
        case "strong":
        case "emphasis":
        case "strikethrough":
        case "underline":
        case "superscript":
        case "subscript":
        case "small":
        case "highlight":
        case "textStyle":
        case "link":
          out.push({ ...inline, content: walkInlines(inline.content) });
          break;
        default:
          out.push(inline);
          break;
      }
    }
    return out;
  };

  const walkBlock = (block: TextViewBlock): TextViewBlock => {
    switch (block.type) {
      case "paragraph":
      case "heading":
        return { ...block, content: walkInlines(block.content) };
      case "blockquote":
        return { ...block, children: block.children.map(walkBlock) };
      case "list":
        return {
          ...block,
          items: block.items.map((item) => ({ ...item, children: item.children.map(walkBlock) })),
        };
      case "details":
        return {
          ...block,
          summary: walkInlines(block.summary),
          children: block.children.map(walkBlock),
        };
      case "table":
        return {
          ...block,
          head: block.head.map((cell) => ({ ...cell, content: walkInlines(cell.content) })),
          rows: block.rows?.map((row) => row.map((cell) => ({ ...cell, content: walkInlines(cell.content) }))),
        };
      case "codeBlock":
        locate(block.code);
        return block;
      case "math":
        locate(block.tex);
        return block;
      default:
        return block;
    }
  };

  return {
    blocks: doc.blocks.map(walkBlock),
    ...(doc.footnotes
      ? {
          footnotes: doc.footnotes.map((footnote) => ({
            ...footnote,
            children: footnote.children.map(walkBlock),
          })),
        }
      : {}),
  };
}
