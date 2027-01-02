import { effortDisplayLabel } from "./format";
import { mainComposerControlsWidth } from "./composer-layout";

export interface DismissibleQuestionLike {
  canDismiss(): boolean;
}

export function composerBottomControlsWidth(input: {
  hasContextRing: boolean;
  hasVoiceButton: boolean;
  question: DismissibleQuestionLike | null | undefined;
  modelLabel: string;
  hasModelChoice: boolean;
  thinkingLevels: readonly string[] | null | undefined;
}): number {
  const efforts = input.thinkingLevels?.length ? input.thinkingLevels : [null];
  const labels = input.hasModelChoice ? efforts.map((level) => effortDisplayLabel(level)) : [""];
  const widths = labels.map((effortLabel) =>
    mainComposerControlsWidth({
      hasContextRing: input.hasContextRing,
      hasVoiceButton: input.hasVoiceButton,
      question: input.question ? { canDismiss: input.question.canDismiss() } : null,
      modelLabel: input.modelLabel,
      effortLabel,
    }),
  );
  return Math.min(...widths);
}

export function quotedComposerBody(quoteText: string, body: string): string {
  return `> ${quoteText.replace(/\n/g, "\n> ")}\n\n${body}`;
}

export function withOptionalQuote(quoteText: string | null | undefined, body: string): string {
  return quoteText != null ? quotedComposerBody(quoteText, body) : body;
}

export function shouldRestoreDraftText(input: { ok: boolean; currentText: string }): boolean {
  return !input.ok && input.currentText === "";
}

export function shouldRestoreClearedQuote(input: {
  ok: boolean;
  currentQuotePresent: boolean;
}): boolean {
  return !input.ok && !input.currentQuotePresent;
}
