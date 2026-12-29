import type { Program } from "acorn";
import { callUi, isUiValue, type Scope, type UiHost, runScripts, valueOf } from "./evaluate";
import { readUiBlock, type UiElement, type UiNode } from "./parse";

export interface InlineUiBundle {
  scheme: string;
  nodes: UiElement[];
  scope: Scope;
}

export type UiItem =
  | { kind: "text"; key: string; text: string; inlineUi?: InlineUiBundle }
  | { kind: "element"; key: string; element: UiView };

const INLINE: Record<string, string> = { b: "**", strong: "**", em: "*", i: "*", code: "`", del: "~~", s: "~~" };
const INLINE_HTML = new Set(["small", "mark", "u", "sub", "sup"]);
const INLINE_UI_NAMES = new Set(["Badge", "Button", "Text"]);

let elementInlineSeq = 0;

const escapeInlineLabel = (raw: string): string =>
  raw.replace(/\\/g, "\\\\").replace(/\]/g, "\\]").replace(/\[/g, "\\[").replace(/\r?\n/g, " ");
const escapeAttr = (raw: string): string =>
  raw.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const ALIASES: Record<string, string> = {
  div: "Stack",
  section: "Stack",
  Box: "Stack",
  Fragment: "Stack",
  p: "Text",
  h1: "Title",
  h2: "Title",
  h3: "Title",
  h4: "Title",
  button: "Button",
  hr: "Divider",
};

const isWord = (value: unknown): value is string | number => typeof value === "string" || typeof value === "number";

function dedent(text: string): string {
  const lines = text.split("\n");
  const indents = lines.slice(1).filter((line) => line.trim()).map((line) => /^\s*/.exec(line)![0].length);
  const cut = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((line, index) => (index === 0 ? line.trimStart() : line.slice(cut))).join("\n").trim();
}

export class UiView {
  constructor(
    readonly node: UiElement,
    readonly scope: Scope,
    readonly arriving = false,
  ) {}

  get name(): string {
    return ALIASES[this.node.name] ?? this.node.name;
  }

  has(name: string): boolean {
    return this.node.attrs.some((attr) => ("spread" in attr ? Object.hasOwn((valueOf(attr.spread, this.scope) ?? {}) as object, name) : attr.name === name));
  }

  attr(name: string): unknown {
    for (const attr of [...this.node.attrs].reverse()) {
      if ("spread" in attr) {
        const value = valueOf(attr.spread, this.scope) as Record<string, unknown> | undefined;
        if (value && Object.hasOwn(value, name)) return value[name];
      } else if (attr.name === name) {
        return typeof attr.value === "object" ? valueOf(attr.value, this.scope) : attr.value;
      }
    }
    return undefined;
  }

  words(name: string): string {
    const value = this.attr(name);
    return isWord(value) ? String(value) : "";
  }

  number(name: string, fallback: number): number {
    const value = this.attr(name);
    const number = value === undefined || value === null || value === "" ? Number.NaN : Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  flag(name: string): boolean {
    const value = this.attr(name);
    return value === "false" ? false : Boolean(value);
  }

  list(name: string): unknown[] {
    const value = this.attr(name);
    return Array.isArray(value) ? value : [];
  }

  call(name: string, ...args: unknown[]) {
    callUi(this.attr(name), this.scope, ...args);
  }

  format(value: number): string {
    const format = this.attr("format");
    if (typeof format === "function") {
      try {
        const words = format(value);
        if (isWord(words)) return String(words);
      } catch {
        return String(value);
      }
    }
    const unit = this.words("unit");
    return `${Number.isInteger(value) ? value : Number(value.toFixed(2))}${unit ? (/^[%°]/.test(unit) ? unit : ` ${unit}`) : ""}`;
  }

  items(): UiItem[] {
    const items: UiItem[] = [];
    let words = "";
    let inlineScheme: string | null = null;
    let inlineNodes: UiElement[] = [];
    const inlineContainer = this.name !== "Row" && this.name !== "Columns";
    const hasTextSibling = this.name === "Text" || this.node.children.some((child) => {
      if (child.type === "text") return child.value.trim().length > 0;
      if (child.type === "expr") {
        const value = valueOf(child.ast, this.scope);
        return isWord(value) && String(value).trim().length > 0;
      }
      if (child.type === "element") {
        return child.name === "span" || child.name === "a" || Boolean(INLINE[child.name]) || INLINE_HTML.has(child.name);
      }
      return false;
    });
    const flush = () => {
      const text = dedent(words);
      if (text) {
        const bundle: InlineUiBundle | undefined =
          inlineScheme && inlineNodes.length > 0
            ? { scheme: inlineScheme, nodes: inlineNodes, scope: this.scope }
            : undefined;
        items.push({ kind: "text", key: `t${items.length}`, text, ...(bundle ? { inlineUi: bundle } : {}) });
      }
      words = "";
      inlineScheme = null;
      inlineNodes = [];
    };
    const inlineHtmlOf = (node: UiElement, scope: Scope): string => {
      const inner = new UiView(node, scope, this.arriving).items().map((item) => (item.kind === "text" ? item.text : item.element.text())).join(" ");
      if (node.name === "span") {
        const style = new UiView(node, scope, this.arriving).words("style");
        return style ? `<span style="${escapeAttr(style)}">${inner}</span>` : inner;
      }
      if (node.name === "a") {
        const href = new UiView(node, scope, this.arriving).words("href");
        return href ? `[${escapeInlineLabel(inner)}](${href})` : inner;
      }
      return `<${node.name}>${inner}</${node.name}>`;
    };
    const addNode = (node: UiElement, scope: Scope, key: string) => {
      const mark = INLINE[node.name];
      if (mark) {
        words += `${mark}${new UiView(node, scope).text()}${mark}`;
        return;
      }
      if (node.name === "br") {
        words += "\n";
        return;
      }
      if (node.name === "span" || node.name === "a" || INLINE_HTML.has(node.name)) {
        words += inlineHtmlOf(node, scope);
        return;
      }
      if (inlineContainer && hasTextSibling && INLINE_UI_NAMES.has(node.name) && (node.name !== "Text" || this.name === "Text")) {
        if (!inlineScheme) inlineScheme = `cairn-inline-ui-el-${++elementInlineSeq}`;
        const view = new UiView(node, scope, this.arriving);
        const label = view.text() || view.words("label") || node.name;
        const idx = inlineNodes.length;
        inlineNodes.push(node);
        words += `[${escapeInlineLabel(label)}](${inlineScheme}:${idx})`;
        return;
      }
      flush();
      items.push({ kind: "element", key: `${key}-${node.name}`, element: new UiView(node, scope, this.arriving) });
    };
    const addValue = (value: unknown, key: string) => {
      if (isWord(value)) words += String(value);
      else if (Array.isArray(value)) value.forEach((one, index) => addValue(one, `${key}.${index}`));
      else if (isUiValue(value)) addNode(value.ui, value.scope, key);
    };
    this.node.children.forEach((child: UiNode, index) => {
      if (child.type === "text") words += child.value;
      else if (child.type === "expr") addValue(valueOf(child.ast, this.scope), String(index));
      else if (child.type === "element") addNode(child, this.scope, String(index));
    });
    flush();
    return items;
  }

  elements(name: string): UiView[] {
    return this.items().flatMap((item) => (item.kind === "element" && item.element.name === name ? [item.element] : []));
  }

  text(): string {
    return this.items().map((item) => (item.kind === "text" ? item.text : item.element.text())).join(" ").trim();
  }
}

const LIVE_WORDS = /(`[^`\n]*`)|\{([^{}\n]{1,160})\}/g;

export function fillWords(text: string, scope: Scope): string {
  return text.replace(LIVE_WORDS, (whole, code: string | undefined, inner: string | undefined) => {
    if (code !== undefined || inner === undefined) return whole;
    const { node } = readUiBlock(`<Text>{${inner}}</Text>`, 0);
    const child = node?.type === "element" ? node.children[0] : undefined;
    const value = child?.type === "expr" ? valueOf(child.ast, scope) : undefined;
    return isWord(value) ? String(value) : whole;
  });
}

const cellText = (value: unknown): string =>
  isUiValue(value) ? new UiView(value.ui, value.scope).text() : value === null || value === undefined ? "" : String(value);

export function tableOf(view: UiView): { columns: { label: string; right: boolean }[]; rows: string[][] } {
  const rows = view.list("rows").map((row) => row as unknown[] | Record<string, unknown>);
  const columns = view.list("columns").map((column) =>
    typeof column === "object" && column !== null ? (column as { key?: string; label?: string; align?: string }) : { label: String(column) },
  );
  const cells = rows.map((row) =>
    Array.isArray(row) ? row.map(cellText) : columns.map((column) => cellText(row?.[(column as { key?: string }).key ?? column.label ?? ""])),
  );
  const numeric = (index: number) => index > 0 && cells.length > 0 && cells.every((row) => /^[-+¥$€£]?[\d,.]+\s?[^\s\d]{0,4}$/.test(row[index] ?? ""));
  return {
    columns: columns.map((column, index) => ({
      label: column.label ?? (column as { key?: string }).key ?? "",
      right: (column as { align?: string }).align ? (column as { align?: string }).align === "right" : numeric(index),
    })),
    rows: cells,
  };
}

function viewAsText(view: UiView): string {
  switch (view.name) {
    case "Title":
      return `**${view.text()}**`;
    case "Badge":
      return view.text() || view.words("label");
    case "Stat":
      return `${view.words("label")}：${view.words("value")}${view.words("detail") ? `（${view.words("detail")}）` : ""}`;
    case "Table": {
      const { columns, rows } = tableOf(view);
      const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
      return [line(columns.map((column) => column.label)), line(columns.map(() => "---")), ...rows.map(line)].join("\n");
    }
    case "LineChart":
    case "BarChart":
      return view.list("data").map((point) => {
        const row = point as Record<string, unknown>;
        return `${row[view.words("x") || "x"]}：${view.format(Number(row[view.words("y") || "y"]))}`;
      }).join("\n");
    case "Diff":
      return view.words("after");
    case "Button":
    case "Slider":
    case "Counter":
    case "Choice":
    case "Input":
    case "Switch":
    case "Image":
    case "svg":
    case "Divider":
      return "";
    default: {
      const title = view.words("title") || view.words("label");
      return [title ? `**${title}**` : "", ...view.items().map((item) => (item.kind === "text" ? item.text : viewAsText(item.element)))]
        .filter(Boolean)
        .join("\n\n");
    }
  }
}

const STILL: UiHost = { state: (_name, initial) => [initial(), () => undefined], ask: () => undefined };

export const stillScope = (scripts: readonly Program[]): Scope => runScripts(scripts, STILL);

export const uiAsText = (node: UiElement, scope: Scope): string => viewAsText(new UiView(node, scope));
