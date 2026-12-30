import { type Expression, Parser, type Program } from "acorn";
import jsx from "acorn-jsx";

export type UiAttr = { name: string; value: Expression | string | true } | { spread: Expression };

export type UiNode =
  | { type: "text"; value: string }
  | { type: "expr"; ast: Expression }
  | { type: "script"; ast: Program }
  | UiElement;

export interface UiElement {
  type: "element";
  name: string;
  attrs: UiAttr[];
  children: UiNode[];
}

export interface UiBlock {
  node: UiElement | Extract<UiNode, { type: "script" }> | null;
  end: number;
  closed: boolean;
}

export const UI_COMPONENTS = [
  "Card",
  "Columns",
  "Row",
  "Stack",
  "Divider",
  "Title",
  "Text",
  "Badge",
  "Stat",
  "Button",
  "Slider",
  "Counter",
  "Choice",
  "Tabs",
  "Tab",
  "Checkbox",
  "Switch",
  "Input",
  "Table",
  "LineChart",
  "BarChart",
  "Ranges",
  "Steps",
  "Step",
  "Progress",
  "Diff",
  "Image",
] as const;

const BLOCK_START = new RegExp(`^[ \\t]*<(?:${UI_COMPONENTS.join("|")}|svg|[Ss][Cc][Rr][Ii][Pp][Tt])(?=[\\s/>]|$)`);
const SCRIPT_START = /^<script(?=[\s/>]|$)/i;
const SCRIPT_END = /<\/script\b[^>]*>/i;

const JsxParser = Parser.extend(jsx());
const OPTIONS = { ecmaVersion: 2024 } as const;

class Unfinished extends Error {}

function expressionAt(text: string, from: number): { ast: Expression | null; end: number } {
  const blank = /^\s*(?:\/\*[\s\S]*?\*\/\s*)*/.exec(text.slice(from))![0].length;
  if (text[from + blank] === "}") return { ast: null, end: from + blank + 1 };
  try {
    const ast = JsxParser.parseExpressionAt(text, from, OPTIONS);
    const rest = /^\s*/.exec(text.slice(ast.end))![0].length;
    if (ast.end + rest >= text.length) throw new Unfinished();
    if (text[ast.end + rest] === "}") return { ast, end: ast.end + rest + 1 };
  } catch (error) {
    if (error instanceof Unfinished) throw error;
    const at = (error as { raisedAt?: number }).raisedAt ?? text.length;
    if (at >= text.length) throw new Unfinished();
  }
  const close = text.indexOf("}", from);
  if (close < 0) throw new Unfinished();
  return { ast: null, end: close + 1 };
}

const NAME = /^[A-Za-z][\w.:-]*/;

function startTagAt(text: string, from: number): { element: UiElement; end: number; selfClosed: boolean } {
  const name = NAME.exec(text.slice(from + 1))![0];
  const element: UiElement = { type: "element", name, attrs: [], children: [] };
  let at = from + 1 + name.length;
  for (;;) {
    at += /^\s*/.exec(text.slice(at))![0].length;
    if (at >= text.length) throw new Unfinished();
    if (text[at] === ">") return { element, end: at + 1, selfClosed: false };
    if (text[at] === "/") {
      if (at + 1 >= text.length) throw new Unfinished();
      if (text[at + 1] === ">") return { element, end: at + 2, selfClosed: true };
      at += 1;
      continue;
    }
    if (text[at] === "{") {
      const dots = /^\{\s*\.\.\./.exec(text.slice(at));
      const { ast, end } = expressionAt(text, at + (dots ? dots[0].length : 1));
      if (dots && ast) element.attrs.push({ spread: ast });
      at = end;
      continue;
    }
    const attr = NAME.exec(text.slice(at))?.[0];
    if (!attr) {
      at += 1;
      continue;
    }
    at += attr.length;
    const equals = /^\s*=\s*/.exec(text.slice(at))?.[0];
    if (!equals) {
      element.attrs.push({ name: attr, value: true });
      continue;
    }
    at += equals.length;
    const open = text[at];
    if (open === undefined) throw new Unfinished();
    if (open === "{") {
      const { ast, end } = expressionAt(text, at + 1);
      if (ast) element.attrs.push({ name: attr, value: ast });
      at = end;
    } else if (open === '"' || open === "'") {
      const close = text.indexOf(open, at + 1);
      if (close < 0) throw new Unfinished();
      element.attrs.push({ name: attr, value: text.slice(at + 1, close) });
      at = close + 1;
    } else {
      const word = /^[^\s>/]*/.exec(text.slice(at))![0];
      element.attrs.push({ name: attr, value: word });
      at += Math.max(1, word.length);
    }
  }
}

function scriptAt(text: string, from: number): UiBlock {
  const written = text.slice(from);
  const open = written.indexOf(">");
  const tail = SCRIPT_END.exec(written);
  if (open < 0 || !tail) return { node: null, end: text.length, closed: false };
  const end = from + tail.index + tail[0].length;
  try {
    const ast = JsxParser.parse(written.slice(open + 1, tail.index), { ...OPTIONS, sourceType: "script", allowReturnOutsideFunction: true });
    return { node: { type: "script", ast }, end, closed: true };
  } catch {
    return { node: null, end, closed: true };
  }
}

export function readUiBlock(text: string, start: number): UiBlock {
  const from = start + /^\s*/.exec(text.slice(start))![0].length;
  if (SCRIPT_START.test(text.slice(from, from + 8))) return scriptAt(text, from);
  let root: UiElement | null = null;
  const open: UiElement[] = [];
  let at = from;
  let words = "";
  const flush = () => {
    if (words) open.at(-1)?.children.push({ type: "text", value: words });
    words = "";
  };
  const cut = (): UiBlock => {
    flush();
    return { node: root, end: text.length, closed: false };
  };
  try {
    while (at < text.length) {
      const char = text[at]!;
      if (char === "{") {
        const { ast, end } = expressionAt(text, at + 1);
        flush();
        if (ast) open.at(-1)?.children.push({ type: "expr", ast });
        at = end;
        continue;
      }
      if (char !== "<") {
        words += char;
        at += 1;
        continue;
      }
      const rest = text.slice(at);
      if (rest === "<" || /^<\/[\w.:-]*\s*$/.test(rest) || (rest.startsWith("<!--") && !rest.includes("-->"))) return cut();
      if (rest.startsWith("<!--")) {
        at += rest.indexOf("-->") + 3;
        continue;
      }
      const closing = /^<\/([\w.:-]*)\s*>/.exec(rest);
      if (closing) {
        flush();
        at += closing[0].length;
        const depth = open.findLastIndex((element) => element.name === closing[1]);
        if (depth >= 0) open.length = depth;
        if (open.length === 0) return { node: root, end: at, closed: true };
        continue;
      }
      if (SCRIPT_START.test(rest)) {
        const script = scriptAt(text, at);
        if (!script.closed) return cut();
        flush();
        if (script.node) open.at(-1)?.children.push(script.node);
        at = script.end;
        continue;
      }
      if (!/^<[A-Za-z]/.test(rest)) {
        words += char;
        at += 1;
        continue;
      }
      const tag = startTagAt(text, at);
      flush();
      if (root) open.at(-1)!.children.push(tag.element);
      else root = tag.element;
      at = tag.end;
      if (!tag.selfClosed) open.push(tag.element);
      else if (open.length === 0) return { node: root, end: at, closed: true };
    }
  } catch (error) {
    if (!(error instanceof Unfinished)) throw error;
  }
  return cut();
}

export type SplitPiece = { text: string } | { source: string; block: UiBlock };

const FENCE = /^\s*(`{3,}|~{3,})/;

const INLINE_START = /^[ \t]*<(?:Badge|Button|Text)(?=[\s/>]|$)/;

export function splitUi(text: string): SplitPiece[] {
  const pieces: SplitPiece[] = [];
  let from = 0;
  let line = 0;
  let fence: string | null = null;
  while (line < text.length) {
    const newline = text.indexOf("\n", line);
    const next = newline < 0 ? text.length : newline + 1;
    const words = text.slice(line, next);
    const mark = FENCE.exec(words)?.[1];
    if (mark && (fence === null || (mark[0] === fence[0] && mark.length >= fence.length))) fence = fence === null ? mark : null;
    else if (fence === null && BLOCK_START.test(words)) {
      const block = readUiBlock(text, line);
      if (INLINE_START.test(words) && block.node?.type === "element") {
        const lineEnd = newline < 0 ? text.length : newline;
        const restOfLine = block.end <= lineEnd ? text.slice(block.end, lineEnd) : "";
        if (restOfLine.trim().length > 0) {
          line = next;
          continue;
        }
      }
      if (line > from) pieces.push({ text: text.slice(from, line) });
      pieces.push({ source: text.slice(line, block.end), block });
      from = block.end;
      line = block.end;
      continue;
    }
    line = next;
  }
  if (from < text.length) pieces.push({ text: text.slice(from) });
  return pieces;
}
