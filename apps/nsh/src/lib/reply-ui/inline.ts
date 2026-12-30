import { stillScope, uiAsText } from "./element";
import type { Scope } from "./evaluate";
import { readUiBlock, type UiElement } from "./parse";
import { UiView } from "./element";

const INLINE_OPEN = /^<(Badge|Button|Text)(?=[\s/>]|$)/;
const PARTIAL_INLINE_OPEN = /<(?:B(?:a(?:d(?:ge?)?)?|u(?:t(?:t(?:on?)?)?)?)?|T(?:e(?:xt?)?)?)$/;
const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})/;

let inlineSchemeSeq = 0;

interface ExtractedInlineUi {
  markdown: string;
  nodes: UiElement[];
  scheme: string;
}

const escapeLinkLabel = (raw: string): string =>
  raw.replace(/\\/g, "\\\\").replace(/\]/g, "\\]").replace(/\[/g, "\\[").replace(/\r?\n/g, " ");

function plainInlineLabel(node: UiElement, scope?: Scope | null): string {
  const view = new UiView(node, scope ?? stillScope([]));
  return view.text() || view.words("label") || node.name;
}

export function hasInlineUiTag(text: string): boolean {
  if (!text.includes("<")) return false;
  let at = 0;
  let fence: string | null = null;
  let lineStart = true;
  while (at < text.length) {
    if (lineStart) {
      const nl = text.indexOf("\n", at);
      const lineEnd = nl < 0 ? text.length : nl + 1;
      const line = text.slice(at, lineEnd);
      const fenceMark = FENCE_OPEN.exec(line)?.[1];
      if (fenceMark && (fence === null || (fenceMark[0] === fence[0] && fenceMark.length >= fence.length))) {
        fence = fence === null ? fenceMark : null;
        at = lineEnd;
        continue;
      }
      if (fence !== null) {
        at = lineEnd;
        continue;
      }
      lineStart = false;
    }
    const ch = text[at]!;
    if (ch === "\n") {
      lineStart = true;
      at += 1;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (text[at + ticks] === "`") ticks += 1;
      const closer = text.indexOf("`".repeat(ticks), at + ticks);
      if (closer >= 0) {
        at = closer + ticks;
        continue;
      }
      at += ticks;
      continue;
    }
    if (ch === "<" && INLINE_OPEN.test(text.slice(at, at + 10))) return true;
    at += 1;
  }
  return false;
}

export function extractInlineUiTags(
  markdown: string,
  options?: { streaming?: boolean; scope?: Scope | null },
): ExtractedInlineUi {
  const streaming = options?.streaming ?? false;
  const scheme = `cairn-inline-ui-${++inlineSchemeSeq}`;
  const nodes: UiElement[] = [];
  if (!markdown.includes("<")) return { markdown, nodes, scheme };

  let out = "";
  let at = 0;
  let fence: string | null = null;
  let lineStart = true;
  while (at < markdown.length) {
    if (lineStart) {
      const nl = markdown.indexOf("\n", at);
      const lineEnd = nl < 0 ? markdown.length : nl + 1;
      const line = markdown.slice(at, lineEnd);
      const fenceMark = FENCE_OPEN.exec(line)?.[1];
      if (fenceMark && (fence === null || (fenceMark[0] === fence[0] && fenceMark.length >= fence.length))) {
        fence = fence === null ? fenceMark : null;
        out += line;
        at = lineEnd;
        continue;
      }
      if (fence !== null) {
        out += line;
        at = lineEnd;
        continue;
      }
      lineStart = false;
    }
    const ch = markdown[at]!;
    if (ch === "\n") {
      out += ch;
      lineStart = true;
      at += 1;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (markdown[at + ticks] === "`") ticks += 1;
      const closer = markdown.indexOf("`".repeat(ticks), at + ticks);
      if (closer >= 0) {
        const end = closer + ticks;
        out += markdown.slice(at, end);
        at = end;
        continue;
      }
      out += markdown.slice(at, at + ticks);
      at += ticks;
      continue;
    }
    if (ch === "<") {
      const match = INLINE_OPEN.exec(markdown.slice(at, at + 10));
      if (match) {
        const block = readUiBlock(markdown, at);
        if (block.node?.type === "element") {
          const view = new UiView(block.node, options?.scope ?? stillScope([]));
          const label = view.text() || view.words("label");
          if (block.closed || label.trim().length > 0) {
            const index = nodes.length;
            nodes.push(block.node);
            out += `[${escapeLinkLabel(label || block.node.name)}](${scheme}:${index})`;
            const span = markdown.slice(at, block.end);
            lineStart = span.endsWith("\n");
            at = block.end;
            continue;
          }
          if (streaming) {
            at = block.end;
            continue;
          }
        } else if (streaming && block.end === markdown.length) {
          at = block.end;
          continue;
        }
      }
    }
    out += ch;
    at += 1;
  }

  if (streaming && fence === null) {
    out = out.replace(PARTIAL_INLINE_OPEN, "");
  }
  return { markdown: out, nodes, scheme };
}

export function stripInlineUiToText(text: string, scope: Scope): string {
  if (!hasInlineUiTag(text)) return text;
  let out = "";
  let at = 0;
  let fence: string | null = null;
  let lineStart = true;
  while (at < text.length) {
    if (lineStart) {
      const nl = text.indexOf("\n", at);
      const lineEnd = nl < 0 ? text.length : nl + 1;
      const line = text.slice(at, lineEnd);
      const fenceMark = FENCE_OPEN.exec(line)?.[1];
      if (fenceMark && (fence === null || (fenceMark[0] === fence[0] && fenceMark.length >= fence.length))) {
        fence = fence === null ? fenceMark : null;
        out += line;
        at = lineEnd;
        continue;
      }
      if (fence !== null) {
        out += line;
        at = lineEnd;
        continue;
      }
      lineStart = false;
    }
    const ch = text[at]!;
    if (ch === "\n") {
      out += ch;
      lineStart = true;
      at += 1;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (text[at + ticks] === "`") ticks += 1;
      const closer = text.indexOf("`".repeat(ticks), at + ticks);
      if (closer >= 0) {
        const end = closer + ticks;
        out += text.slice(at, end);
        at = end;
        continue;
      }
      out += text.slice(at, at + ticks);
      at += ticks;
      continue;
    }
    if (ch === "<" && INLINE_OPEN.test(text.slice(at, at + 10))) {
      const block = readUiBlock(text, at);
      if (block.node?.type === "element") {
        out += uiAsText(block.node, scope) || plainInlineLabel(block.node, scope);
        at = block.end;
        continue;
      }
    }
    out += ch;
    at += 1;
  }
  return out;
}

export function parseInlineUiLink(url: string, scheme: string, nodes: readonly UiElement[]): UiElement | null {
  const prefix = `${scheme}:`;
  if (!url.startsWith(prefix)) return null;
  const idx = Number.parseInt(url.slice(prefix.length), 10);
  if (!Number.isInteger(idx) || idx < 0 || idx >= nodes.length) return null;
  return nodes[idx] ?? null;
}
