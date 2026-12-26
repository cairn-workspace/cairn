import type { RichNodeJSON } from "nsh/base";
import { type Mention, mentionPieces, mentionToken } from "./mentions";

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

export function composerTextDoc(text: string): RichNodeJSON {
  return {
    type: "doc",
    content: text.split("\n").map((line) => (line ? { type: "paragraph", content: lineContent(line) } : { type: "paragraph" })),
  };
}

const nodeSize = (node: RichNodeJSON): number => {
  if (node.type === "text") return (node.text ?? "").length;
  if (node.type === "mention" || node.type === "hardBreak") return 1;
  return 2 + contentSize(node);
};

const contentSize = (node: RichNodeJSON): number => (node.content ?? []).reduce((sum, child) => sum + nodeSize(child), 0);

export const composerTextEnd = (doc: RichNodeJSON): number => Math.max(1, contentSize(doc) - 1);
