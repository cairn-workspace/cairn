export type ComposerInputTarget = "question" | "chat";

export function resolveQuestionComposerTarget(input: {
  hasQuestion: boolean;
  collapsed: boolean;
}): ComposerInputTarget {
  return input.hasQuestion && !input.collapsed ? "question" : "chat";
}
