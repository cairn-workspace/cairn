import { mentionsAsText } from "../../../../../packages/shared/src/mentions";
import { withoutMarks } from "../../../../../packages/shared/src/records/reply-mark";
import { fillWords, stillScope, uiAsText } from "./element";
import { splitUi } from "./parse";

export function readableReply(marked: string): string {
  const text = mentionsAsText(withoutMarks(marked));
  const pieces = splitUi(text);
  if (pieces.every((piece) => "text" in piece)) return text;
  const scope = stillScope(pieces.flatMap((piece) => ("block" in piece && piece.block.node?.type === "script" ? [piece.block.node.ast] : [])));
  return pieces
    .map((piece) => {
      if ("text" in piece) return fillWords(piece.text, scope).trim();
      return piece.block.node?.type === "element" ? uiAsText(piece.block.node, scope) : "";
    })
    .filter(Boolean)
    .join("\n\n");
}
