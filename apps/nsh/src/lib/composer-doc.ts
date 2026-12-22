import type { RichNodeJSON } from "nsh/base";

function inlineText(node: RichNodeJSON): string {
  return (node.content ?? []).map((child) => (child.type === "hardBreak" ? "\n" : (child.text ?? ""))).join("");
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

export function composerTextDoc(text: string): RichNodeJSON {
  return {
    type: "doc",
    content: text.split("\n").map((line) => (line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" })),
  };
}
