import type { RichNodeJSON, RichSliceJSON } from "nsh/base";
import { type Mention, mentionPieces, mentionToken } from "./mentions";

const ORDERED_ITEM_RE = /^([ \t\u00a0]*)(\d{1,9})\.[ \t\u00a0]+(.*)$/;
const BULLET_ITEM_RE = /^([ \t\u00a0]*)([-*+])[ \t\u00a0]+(.*)$/;

function indentWidth(raw: string): number {
  let width = 0;
  for (const ch of raw) width += ch === "\t" ? 2 : 1;
  return width;
}

const mentionOf = (attrs: RichNodeJSON["attrs"]): Mention => ({
  kind: String(attrs?.kind) as Mention["kind"],
  id: String(attrs?.id),
  label: String(attrs?.label),
});

const nodeText = (node: RichNodeJSON) => {
  if (node.type === "hardBreak") return "\n";
  return node.type === "mention" ? mentionToken(mentionOf(node.attrs)) : (node.text ?? "");
};

function inlineText(node: RichNodeJSON): string {
  return (node.content ?? []).map(nodeText).join("");
}

function listLines(list: RichNodeJSON): string[] {
  const first = Number(list.attrs?.start ?? 1);
  return (list.content ?? []).flatMap((item, i) => {
    const marker = list.type === "orderedList" ? `${first + i}. ` : "- ";
    const pad = " ".repeat(marker.length);
    return (item.content ?? [])
      .flatMap((block) => (isList(block) ? listLines(block) : inlineText(block).split("\n")))
      .map((line, at) => (at === 0 ? marker : pad) + line);
  });
}

function isList(node: RichNodeJSON): boolean {
  return node.type === "orderedList" || node.type === "bulletList";
}

export function composerDocText(doc: RichNodeJSON): string {
  let text = "";
  let afterList = false;
  for (const [i, block] of (doc.content ?? []).entries()) {
    const list = isList(block);
    if (i > 0) text += afterList ? "\n\n" : "\n";
    text += list ? listLines(block).join("\n") : inlineText(block);
    afterList = list;
  }
  return text;
}

const lineContent = (line: string): RichNodeJSON[] =>
  mentionPieces(line).map((piece) =>
    "text" in piece ? { type: "text", text: piece.text } : { type: "mention", attrs: { ...piece.mention } },
  );

const paragraphNode = (line: string): RichNodeJSON =>
  line ? { type: "paragraph", content: lineContent(line) } : { type: "paragraph" };

interface ParsedListItem {
  indent: number;
  markerLen: number;
  type: "orderedList" | "bulletList";
  start: number;
  text: string;
}

function parseListItem(line: string): ParsedListItem | null {
  const ordered = ORDERED_ITEM_RE.exec(line);
  if (ordered) {
    const indent = indentWidth(ordered[1]!);
    const digits = ordered[2]!;
    return {
      indent,
      markerLen: digits.length + 2,
      type: "orderedList",
      start: Number(digits),
      text: ordered[3]!,
    };
  }
  const bullet = BULLET_ITEM_RE.exec(line);
  if (bullet) {
    return {
      indent: indentWidth(bullet[1]!),
      markerLen: 2,
      type: "bulletList",
      start: 1,
      text: bullet[3]!,
    };
  }
  return null;
}

export function hasMarkdownList(text: string): boolean {
  const normalized = text.replace(/\r\n?/g, "\n");
  for (const line of normalized.split("\n")) {
    if (parseListItem(line) !== null) return true;
  }
  return false;
}

export function hasComposerRichText(text: string): boolean {
  if (hasMarkdownList(text)) return true;
  return mentionPieces(text.replace(/\r\n?/g, "\n")).some((piece) => "mention" in piece);
}

interface ListFrame {
  indent: number;
  markerLen: number;
  type: "orderedList" | "bulletList";
  start: number;
  list: RichNodeJSON;
  lastItem: RichNodeJSON;
}

export function composerTextDoc(text: string): RichNodeJSON {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const content: RichNodeJSON[] = [];
  const stack: ListFrame[] = [];
  let pendingBlank = false;

  const makeListNode = (item: ParsedListItem): RichNodeJSON =>
    item.type === "orderedList"
      ? { type: "orderedList", attrs: { start: item.start }, content: [] }
      : { type: "bulletList", content: [] };

  const pushItem = (item: ParsedListItem) => {
    const listItem: RichNodeJSON = { type: "listItem", content: [paragraphNode(item.text)] };

    while (stack.length > 0 && stack.at(-1)!.indent > item.indent) {
      stack.pop();
    }

    const top = stack.at(-1);
    if (top && item.indent > top.indent) {
      const nested = makeListNode(item);
      nested.content!.push(listItem);
      top.lastItem.content!.push(nested);
      stack.push({
        indent: item.indent,
        markerLen: item.markerLen,
        type: item.type,
        start: item.start,
        list: nested,
        lastItem: listItem,
      });
      return;
    }

    if (top && top.indent === item.indent && top.type === item.type) {
      const nextIndex = top.start + (top.list.content?.length ?? 0);
      const continuesOrdered = item.type !== "orderedList" || !pendingBlank || item.start === nextIndex;
      if (continuesOrdered) {
        top.list.content!.push(listItem);
        top.lastItem = listItem;
        return;
      }
      stack.pop();
    } else if (top && top.indent === item.indent) {
      stack.pop();
    }

    const parent = stack.at(-1);
    const list = makeListNode(item);
    list.content!.push(listItem);
    if (parent) {
      parent.lastItem.content!.push(list);
    } else {
      content.push(list);
    }
    stack.push({
      indent: item.indent,
      markerLen: item.markerLen,
      type: item.type,
      start: item.start,
      list,
      lastItem: listItem,
    });
  };

  for (const line of lines) {
    if (line === "") {
      if (stack.length > 0) {
        if (pendingBlank) {
          stack.length = 0;
          content.push({ type: "paragraph" });
          pendingBlank = false;
        } else {
          pendingBlank = true;
        }
      } else {
        content.push({ type: "paragraph" });
      }
      continue;
    }

    const item = parseListItem(line);
    if (item) {
      pushItem(item);
      pendingBlank = false;
      continue;
    }

    if (stack.length > 0 && !pendingBlank) {
      const top = stack.at(-1)!;
      const minIndent = top.indent + top.markerLen;
      const trimmedLead = line.replace(/^[ \t\u00a0]+/, "");
      const leadingRaw = line.slice(0, line.length - trimmedLead.length);
      const leadingSpaces = indentWidth(leadingRaw);
      if (leadingSpaces >= minIndent) {
        top.lastItem.content!.push(paragraphNode(trimmedLead));
        continue;
      }
    }

    stack.length = 0;
    pendingBlank = false;
    content.push(paragraphNode(line));
  }

  if (pendingBlank) {
    content.push({ type: "paragraph" });
  }

  return { type: "doc", content };
}

export function transformPastedComposerSlice(slice: RichSliceJSON): RichSliceJSON {
  if (!slice.content || slice.content.length === 0) return slice;
  const nextBlocks: RichNodeJSON[] = [];
  let changed = false;
  let run: RichNodeJSON[] = [];

  const flushRun = () => {
    if (run.length === 0) return;
    const raw = run.map((block) => inlineText(block)).join("\n");
    if (hasComposerRichText(raw)) {
      const converted = composerTextDoc(raw).content ?? [];
      if (converted.length > 0) {
        nextBlocks.push(...converted);
        changed = true;
        run = [];
        return;
      }
    }
    nextBlocks.push(...run);
    run = [];
  };

  for (const block of slice.content) {
    if (block.type === "paragraph") {
      run.push(block);
    } else {
      flushRun();
      nextBlocks.push(block);
    }
  }
  flushRun();

  if (!changed || nextBlocks.length === 0) return slice;
  return {
    content: nextBlocks,
    openStart: nextBlocks[0]?.type === "paragraph" ? Math.min(slice.openStart ?? 0, 1) : 0,
    openEnd: nextBlocks.at(-1)?.type === "paragraph" ? Math.min(slice.openEnd ?? 0, 1) : 0,
  };
}

const nodeSize = (node: RichNodeJSON): number => {
  if (node.type === "text") return (node.text ?? "").length;
  if (node.type === "mention" || node.type === "hardBreak") return 1;
  return 2 + contentSize(node);
};

const contentSize = (node: RichNodeJSON): number => (node.content ?? []).reduce((sum, child) => sum + nodeSize(child), 0);

export const composerTextEnd = (doc: RichNodeJSON): number => {
  let pos = contentSize(doc);
  let cur = doc.content?.at(-1);
  while (cur) {
    if (cur.type === "paragraph") return Math.max(1, pos - 1);
    pos -= 1;
    cur = cur.content?.at(-1);
  }
  return Math.max(1, pos);
};
