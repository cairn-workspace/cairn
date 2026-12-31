import { expect, test } from "nsh/test";
import {
  composerNeedsTwoRows,
  estimatedTextWidth,
  mainComposerControlsWidth,
  MODEL_LABEL_MAX_PX,
  modelButtonWidth,
} from "../src/lib/composer-layout";

const wide = {
  placeholder: "发送消息，@ 提及工具或 / 输入命令…",
  composerWidth: 800,
  controlsWidth: 340,
  attachments: 0,
};

test("stays single row until text would crowd controls, wraps, attaches, or voice starts", () => {
  expect(composerNeedsTwoRows({ ...wide, draft: "" })).toBe(false);
  expect(composerNeedsTwoRows({ ...wide, draft: "帮我看一下今天的任务" })).toBe(false);
  expect(composerNeedsTwoRows({ ...wide, draft: "帮我看一下今天的任务".repeat(4) })).toBe(true);
  expect(composerNeedsTwoRows({ ...wide, draft: "a".repeat(80) })).toBe(true);
  expect(composerNeedsTwoRows({ ...wide, draft: "line one\nline two" })).toBe(true);
  expect(composerNeedsTwoRows({ ...wide, draft: "", attachments: 1 })).toBe(true);
  expect(composerNeedsTwoRows({ ...wide, draft: "", voiceActive: true })).toBe(true);
});

test("narrow composer switches to two rows instead of squeezing the placeholder", () => {
  expect(composerNeedsTwoRows({ ...wide, draft: "", composerWidth: 560 })).toBe(true);
  expect(
    composerNeedsTwoRows({
      ...wide,
      draft: "",
      placeholder: "发送消息…",
      composerWidth: 420,
      controlsWidth: 230,
    }),
  ).toBe(false);
  expect(
    composerNeedsTwoRows({
      ...wide,
      draft: "",
      placeholder: "发送消息…",
      composerWidth: 360,
      controlsWidth: 230,
    }),
  ).toBe(true);
});

test("composer that is already two rows for its placeholder stays two rows after typing short text", () => {
  const narrow = {
    placeholder: "发给 Coordinator，@ 工具或 / 命令…",
    composerWidth: 560,
    controlsWidth: 340,
    attachments: 0,
  };
  expect(composerNeedsTwoRows({ ...narrow, draft: "" })).toBe(true);
  expect(composerNeedsTwoRows({ ...narrow, draft: "a" })).toBe(true);
  expect(composerNeedsTwoRows({ ...narrow, draft: "这里还有 bug" })).toBe(true);

  expect(composerNeedsTwoRows({ ...wide, draft: "" })).toBe(false);
  expect(composerNeedsTwoRows({ ...wide, draft: "收到" })).toBe(false);
  expect(composerNeedsTwoRows({ ...wide, draft: "帮我看一下今天的任务".repeat(4) })).toBe(true);
  expect(composerNeedsTwoRows({ ...wide, draft: "" })).toBe(false);
});

test("model button width caps long labels and mainComposerControlsWidth reflects active controls", () => {
  expect(modelButtonWidth("a".repeat(100), "High")).toBe(
    48 + MODEL_LABEL_MAX_PX + estimatedTextWidth("High"),
  );
  const minimal = mainComposerControlsWidth({
    hasContextRing: false,
    hasVoiceButton: false,
    question: null,
    modelLabel: "Sonnet",
    effortLabel: "High",
  });
  const withIcons = mainComposerControlsWidth({
    hasContextRing: true,
    hasVoiceButton: true,
    question: null,
    modelLabel: "Sonnet",
    effortLabel: "High",
  });
  expect(withIcons - minimal).toBe(60);

  const qFixed = mainComposerControlsWidth({
    hasContextRing: true,
    hasVoiceButton: false,
    question: { canDismiss: false },
    modelLabel: "Sonnet",
    effortLabel: "High",
  });
  const qDismissible = mainComposerControlsWidth({
    hasContextRing: true,
    hasVoiceButton: false,
    question: { canDismiss: true },
    modelLabel: "Sonnet",
    effortLabel: "High",
  });
  expect(qDismissible - qFixed).toBe(90);
});
