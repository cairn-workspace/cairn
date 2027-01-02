import { expect, test } from "nsh/test";
import { mainComposerControlsWidth } from "../src/lib/composer-layout";
import { effortDisplayLabel } from "../src/lib/format";
import {
  composerBottomControlsWidth,
  quotedComposerBody,
  shouldRestoreClearedQuote,
  shouldRestoreDraftText,
  withOptionalQuote,
} from "../src/lib/composer-shared-behavior";

test("quotedComposerBody and withOptionalQuote match legacy quote template including empty quote string", () => {
  const samples: Array<[string | null | undefined, string]> = [
    [null, "直接发送"],
    [undefined, "直接发送"],
    ["第一行\n第二行", "补充说明"],
    ["", "空引用也保持旧行为"],
    ["多行\n\n空行", "多行\n正文"],
  ];
  for (const [quoteText, text] of samples) {
    const legacyWords = quoteText !== null && quoteText !== undefined
      ? `> ${quoteText.replace(/\n/g, "\n> ")}\n\n${text}`
      : text;
    expect(withOptionalQuote(quoteText, text)).toBe(legacyWords);
    if (quoteText != null) {
      expect(quotedComposerBody(quoteText, text)).toBe(legacyWords);
    }
  }
});

test("composerBottomControlsWidth matches ConversationPane, TaskThreadTab, and SideChatTab legacy width formulas", () => {
  const cases = [
    { hasContextRing: true, hasVoiceButton: true, question: { canDismiss: () => true }, modelLabel: "DeepSeek V4", hasModelChoice: true, level: "high" as string | null },
    { hasContextRing: true, hasVoiceButton: false, question: { canDismiss: () => false }, modelLabel: "Claude Sonnet", hasModelChoice: true, level: null },
    { hasContextRing: false, hasVoiceButton: true, question: null, modelLabel: "选择模型", hasModelChoice: false, level: null },
  ];

  // ConversationPane legacy: selectedThinkingLevel ?? currentModelMeta()?.thinkingDefault ?? null
  for (const c of cases) {
    const legacy = mainComposerControlsWidth({
      hasContextRing: c.hasContextRing,
      hasVoiceButton: c.hasVoiceButton,
      question: c.question ? { canDismiss: c.question.canDismiss() } : null,
      modelLabel: c.modelLabel,
      effortLabel: c.hasModelChoice ? effortDisplayLabel(c.level ?? null) : "",
    });
    const next = composerBottomControlsWidth({ ...c, thinkingLevels: c.level ? [c.level] : null });
    expect(next).toBe(legacy);
  }
});

test("the room kept for the effort is the same whichever is chosen", () => {
  const input = { hasContextRing: false, hasVoiceButton: true, question: null, modelLabel: "GPT", hasModelChoice: true };
  const shortest = composerBottomControlsWidth({ ...input, thinkingLevels: ["low"] });
  expect(composerBottomControlsWidth({ ...input, thinkingLevels: ["low", "medium", "high"] })).toBe(shortest);
});

test("words and quote come back only after a failed send into an empty box", () => {
  const texts = ["", "typed during flight", " "];
  for (const ok of [true, false]) {
    for (const currentText of texts) {
      expect(shouldRestoreDraftText({ ok, currentText })).toBe(!ok && currentText === "");
      for (const currentQuotePresent of [true, false]) {
        expect(shouldRestoreClearedQuote({ ok, currentQuotePresent })).toBe(!ok && !currentQuotePresent);
      }
    }
  }
});

test("what the owner typed during a send is never replaced", () => {
  // Case 1: send failed while owner typed new text -> no text restore, no quote restore
  const typedDuringFlight = { ok: false, currentText: "新打的字" };
  expect(shouldRestoreDraftText(typedDuringFlight)).toBe(false);
  expect(shouldRestoreDraftText(typedDuringFlight) && shouldRestoreClearedQuote({ ok: false, currentQuotePresent: false })).toBe(false);

  // Case 2: send failed with empty box and cleared quote -> both come back
  const failedEmpty = { ok: false, currentText: "" };
  expect(shouldRestoreDraftText(failedEmpty)).toBe(true);
  expect(shouldRestoreClearedQuote({ ok: false, currentQuotePresent: false })).toBe(true);

  // Case 3: send succeeded and the box is empty
  expect(shouldRestoreDraftText({ ok: true, currentText: "" })).toBe(false);
  expect(shouldRestoreClearedQuote({ ok: true, currentQuotePresent: false })).toBe(false);
});
