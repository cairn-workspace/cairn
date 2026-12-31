export type ComposerInputTarget = "question" | "chat";

export function resolveEffectiveComposerTarget(input: {
  hasActiveQuestion: boolean;
  preferred: ComposerInputTarget;
}): ComposerInputTarget {
  return input.hasActiveQuestion ? input.preferred : "chat";
}

export function toggleComposerTarget(current: ComposerInputTarget): ComposerInputTarget {
  return current === "question" ? "chat" : "question";
}

export function buildComposerModeHintText(input: {
  target: ComposerInputTarget;
  otherHasDraft: boolean;
  answeringLabel: string;
  chatLabel: string;
  switchToChatLabel: string;
  switchToQuestionLabel: string;
  otherDraftLabel: string;
}): string {
  const parts =
    input.target === "question"
      ? [input.answeringLabel, input.switchToChatLabel]
      : [input.chatLabel, input.switchToQuestionLabel];
  if (input.otherHasDraft) parts.push(input.otherDraftLabel);
  return parts.join(" · ");
}
