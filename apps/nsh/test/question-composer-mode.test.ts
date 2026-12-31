import { expect, test } from "nsh/test";
import {
  buildComposerModeHintText,
  resolveEffectiveComposerTarget,
  toggleComposerTarget,
} from "../src/lib/question-composer-mode";

test("resolveEffectiveComposerTarget falls back to chat when no active question exists", () => {
  expect(resolveEffectiveComposerTarget({ hasActiveQuestion: false, preferred: "question" })).toBe("chat");
  expect(resolveEffectiveComposerTarget({ hasActiveQuestion: false, preferred: "chat" })).toBe("chat");
  expect(resolveEffectiveComposerTarget({ hasActiveQuestion: true, preferred: "question" })).toBe("question");
  expect(resolveEffectiveComposerTarget({ hasActiveQuestion: true, preferred: "chat" })).toBe("chat");
});

test("toggleComposerTarget flips strictly between question and chat", () => {
  expect(toggleComposerTarget("question")).toBe("chat");
  expect(toggleComposerTarget("chat")).toBe("question");
});

test("buildComposerModeHintText surfaces active mode and saved draft cue for the inactive slot", () => {
  const ansText = buildComposerModeHintText({
    target: "question",
    otherHasDraft: true,
    answeringLabel: "回答当前问题",
    chatLabel: "主对话输入",
    switchToChatLabel: "按 Tab 切换主对话",
    switchToQuestionLabel: "按 Tab 切回回答",
    otherDraftLabel: "主对话有草稿",
  });
  expect(ansText).toBe("回答当前问题 · 按 Tab 切换主对话 · 主对话有草稿");

  const chatText = buildComposerModeHintText({
    target: "chat",
    otherHasDraft: false,
    answeringLabel: "回答当前问题",
    chatLabel: "主对话输入",
    switchToChatLabel: "按 Tab 切换主对话",
    switchToQuestionLabel: "按 Tab 切回回答",
    otherDraftLabel: "问题有草稿",
  });
  expect(chatText).toBe("主对话输入 · 按 Tab 切回回答");
});
