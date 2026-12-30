import { mentionsAsText } from "../../../../../packages/shared/src/tools/mentions";
import { withoutMarks } from "../../../../../packages/shared/src/protocol/reply-mark";
import { fillWords, stillScope, uiAsText } from "./element";
import { hasInlineUiTag, stripInlineUiToText } from "./inline";
import { splitUi } from "./parse";

export function readableReply(marked: string): string {
  const text = mentionsAsText(withoutMarks(marked));
  const pieces = splitUi(text);
  if (pieces.every((piece) => "text" in piece)) {
    return hasInlineUiTag(text) ? stripInlineUiToText(text, stillScope([])) : text;
  }
  const scope = stillScope(pieces.flatMap((piece) => ("block" in piece && piece.block.node?.type === "script" ? [piece.block.node.ast] : [])));
  return pieces
    .map((piece) => {
      if ("text" in piece) return stripInlineUiToText(fillWords(piece.text, scope), scope).trim();
      return piece.block.node?.type === "element" ? uiAsText(piece.block.node, scope) : "";
    })
    .filter(Boolean)
    .join("\n\n");
}
