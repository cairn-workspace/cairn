import { expect, test } from "nsh/test";
import {
  buildReceiptCollapsedSummary,
  collectReceiptAnswerAttachments,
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

test("buildReceiptCollapsedSummary counts attachment-only answers without leaking raw filenames", () => {
  const fromArray = buildReceiptCollapsedSummary([
    {
      choices: [],
      answerText: "",
      answerAttachments: ["![screenshot-20261231-204101.png](attachment:team/shot-1.png)"],
    },
  ]);
  expect(fromArray).toMatch(/1\s*(个附件|attached)/);
  expect(fromArray).not.toContain("screenshot-20261231-204101.png");

  const fromEmbedded = buildReceiptCollapsedSummary([
    {
      choices: undefined,
      answerText:
        "![shot-a.png](attachment:team/a.png)\n![shot-b.png](attachment:team/b.png)",
    },
  ]);
  expect(fromEmbedded).toMatch(/2\s*(个附件|attached)/);
  expect(fromEmbedded).not.toContain("shot-a.png");

  const choiceWithImage = buildReceiptCollapsedSummary([
    {
      choices: ["合并到主干"],
      answerText: "",
      answerAttachments: ["![screenshot-20261231-204101.png](attachment:team/shot-1.png)"],
    },
  ]);
  expect(choiceWithImage).toBe("合并到主干");
  expect(choiceWithImage).not.toContain("screenshot-20261231-204101.png");
});

test("collectReceiptAnswerAttachments deduplicates sibling question attachments in order", () => {
  const items = collectReceiptAnswerAttachments([
    {
      choices: ["合并到主干"],
      answerText: "",
      answerAttachments: ["![shot-1.png](attachment:team/shot-1.png)"],
    },
    {
      choices: [],
      answerText: "补充说明 ![report.pdf](attachment:team/rep-1.pdf)",
      answerAttachments: [
        "![shot-1.png](attachment:team/shot-1.png)",
        "![shot-2.png](attachment:team/shot-2.png)",
      ],
    },
  ]);
  expect(items.map((a) => `${a.kind}:${a.attachmentId}`)).toEqual([
    "image:shot-1",
    "file:rep-1",
    "image:shot-2",
  ]);
});
