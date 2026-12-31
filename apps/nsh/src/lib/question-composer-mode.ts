export type ComposerInputTarget = "question" | "chat";

export function resolveQuestionComposerTarget(input: {
  hasQuestion: boolean;
  collapsed: boolean;
}): ComposerInputTarget {
  return input.hasQuestion && !input.collapsed ? "question" : "chat";
}

function summarizeAnswerItem(item: { choices?: readonly string[]; answerText: string }): string {
  const choiceText = (item.choices ?? []).map((c) => c.trim()).filter(Boolean).join(", ");
  const raw = choiceText || item.answerText;
  return raw
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_>#~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildReceiptCollapsedSummary(
  items: readonly { choices?: readonly string[]; answerText: string }[],
  maxItems = 2,
): string {
  const picked: string[] = [];
  for (const item of items) {
    if (picked.length >= maxItems) break;
    const text = summarizeAnswerItem(item);
    if (text) picked.push(text);
  }
  return picked.join(" · ");
}
