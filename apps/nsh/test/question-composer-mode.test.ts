import { expect, test } from "nsh/test";
import { resolveQuestionComposerTarget } from "../src/lib/question-composer-mode";

test("resolveQuestionComposerTarget routes to question only when a pending question is expanded", () => {
  expect(resolveQuestionComposerTarget({ hasQuestion: false, collapsed: false })).toBe("chat");
  expect(resolveQuestionComposerTarget({ hasQuestion: false, collapsed: true })).toBe("chat");
  expect(resolveQuestionComposerTarget({ hasQuestion: true, collapsed: true })).toBe("chat");
  expect(resolveQuestionComposerTarget({ hasQuestion: true, collapsed: false })).toBe("question");
});
