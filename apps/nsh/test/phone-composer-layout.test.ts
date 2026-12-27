import { expect, test } from "nsh/test";
import {
  availableCollapsedInputWidth,
  estimatedPhoneTextWidth,
  phoneComposerExpanded,
} from "../src/mobile/phone-composer-layout";

test("stays collapsed in single-row pill when draft is empty", () => {
  expect(
    phoneComposerExpanded({
      draft: "",
      composerWidth: 360,
      hasVoiceButton: true,
      attachments: 0,
      hasQuote: false,
      hasQuestion: false,
      voiceActive: false,
      talking: false,
      manualExpanded: false,
    }),
  ).toBe(false);
});

test("stays collapsed for short single-line input before reaching model icon", () => {
  expect(
    phoneComposerExpanded({
      draft: "Fix bug",
      composerWidth: 360,
      hasVoiceButton: true,
      attachments: 0,
      hasQuote: false,
      hasQuestion: false,
      voiceActive: false,
      talking: false,
      manualExpanded: false,
    }),
  ).toBe(false);
});

test("expands when typed text reaches the collapsed model icon width", () => {
  const room = availableCollapsedInputWidth(360, true);
  expect(room).toBeGreaterThan(100);
  expect(room).toBeLessThan(260);
  const longDraft = "Please review the deployment pipeline and check why iOS failed";
  expect(estimatedPhoneTextWidth(longDraft)).toBeGreaterThanOrEqual(room);
  expect(
    phoneComposerExpanded({
      draft: longDraft,
      composerWidth: 360,
      hasVoiceButton: true,
      attachments: 0,
      hasQuote: false,
      hasQuestion: false,
      voiceActive: false,
      talking: false,
      manualExpanded: false,
    }),
  ).toBe(true);
});

test("expands on newline, attachments, quote, question, voice, or manual expand", () => {
  const base = {
    draft: "hi",
    composerWidth: 360,
    hasVoiceButton: true,
    attachments: 0,
    hasQuote: false,
    hasQuestion: false,
    voiceActive: false,
    talking: false,
    manualExpanded: false,
  };
  expect(phoneComposerExpanded({ ...base, draft: "line1\nline2" })).toBe(true);
  expect(phoneComposerExpanded({ ...base, attachments: 1 })).toBe(true);
  expect(phoneComposerExpanded({ ...base, hasQuote: true })).toBe(true);
  expect(phoneComposerExpanded({ ...base, hasQuestion: true })).toBe(true);
  expect(phoneComposerExpanded({ ...base, voiceActive: true })).toBe(true);
  expect(phoneComposerExpanded({ ...base, talking: true })).toBe(true);
  expect(phoneComposerExpanded({ ...base, manualExpanded: true })).toBe(true);
});
