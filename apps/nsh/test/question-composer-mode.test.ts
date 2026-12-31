import { expect, test } from "nsh/test";
import {
  buildReceiptCollapsedSummary,
  resolveQuestionComposerTarget,
} from "../src/lib/question-composer-mode";

test("resolveQuestionComposerTarget routes to question only when a pending question is expanded", () => {
  expect(resolveQuestionComposerTarget({ hasQuestion: false, collapsed: false })).toBe("chat");
  expect(resolveQuestionComposerTarget({ hasQuestion: false, collapsed: true })).toBe("chat");
  expect(resolveQuestionComposerTarget({ hasQuestion: true, collapsed: true })).toBe("chat");
  expect(resolveQuestionComposerTarget({ hasQuestion: true, collapsed: false })).toBe("question");
});

test("buildReceiptCollapsedSummary joins concise choice and free-text previews cleanly", () => {
  expect(
    buildReceiptCollapsedSummary([
      { choices: ["统一悬浮展开"], answerText: "图片、视频和 HTML 全部统一。" },
      { choices: undefined, answerText: "放到**行头右侧**\n不要多余标题" },
      { choices: ["第三项应截断"], answerText: "" },
    ]),
  ).toBe("统一悬浮展开 · 放到行头右侧 不要多余标题");

  expect(
    buildReceiptCollapsedSummary([
      { choices: [], answerText: "   " },
      { choices: undefined, answerText: "" },
    ]),
  ).toBe("");

  expect(
    buildReceiptCollapsedSummary([
      { choices: ["保留"], answerText: "![proto.html](attachment:team/p.html) 说明" },
    ]),
  ).toBe("保留");
});
