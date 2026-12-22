import { expect, test } from "nsh/test";
import { composerNeedsTwoRows } from "../src/lib/composer-layout";

const wide = { placeholder: "发送消息，@ 提及工具或 / 输入命令…", composerWidth: 800, controlsWidth: 340, attachments: 0 };

test("the composer is one row until the text would run under the controls, a line break or an attachment comes", () => {
  expect(composerNeedsTwoRows({ ...wide, draft: "" })).toBe(false);
  expect(composerNeedsTwoRows({ ...wide, draft: "帮我看一下今天的任务" })).toBe(false);
  expect(composerNeedsTwoRows({ ...wide, draft: "帮我看一下今天的任务".repeat(4) })).toBe(true);
  expect(composerNeedsTwoRows({ ...wide, draft: "a".repeat(80) })).toBe(true);
  expect(composerNeedsTwoRows({ ...wide, draft: "line one\nline two" })).toBe(true);
  expect(composerNeedsTwoRows({ ...wide, draft: "", attachments: 1 })).toBe(true);
});

test("a narrow composer gives the text its own row instead of squeezing the placeholder between the buttons", () => {
  expect(composerNeedsTwoRows({ ...wide, draft: "", composerWidth: 560 })).toBe(true);
  expect(composerNeedsTwoRows({ ...wide, draft: "", placeholder: "发送消息…", composerWidth: 420, controlsWidth: 230 })).toBe(false);
  expect(composerNeedsTwoRows({ ...wide, draft: "", placeholder: "发送消息…", composerWidth: 360, controlsWidth: 230 })).toBe(true);
});
