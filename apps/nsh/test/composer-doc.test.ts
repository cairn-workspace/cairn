import type { RichNodeJSON } from "nsh/base";
import { expect, test } from "nsh/test";
import {
  composerDocText,
  composerTextDoc,
  composerTextEnd,
  hasComposerRichText,
  transformPastedComposerSlice,
} from "../src/lib/composer-doc";

test("composerTextDoc parses Markdown lists and round-trips through composerDocText", () => {
  const ordered = "1. favorite prototype\n2. 我点击收起";
  expect(composerTextDoc(ordered)).toEqual({
    type: "doc",
    content: [
      {
        type: "orderedList",
        attrs: { start: 1 },
        content: [
          { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "favorite prototype" }] }] },
          { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "我点击收起" }] }] },
        ],
      },
    ],
  });
  expect(composerDocText(composerTextDoc(ordered))).toBe(ordered);

  const customStart = "3. 第三条\n4. 第四条";
  expect(composerTextDoc(customStart).content?.[0]).toMatchObject({ type: "orderedList", attrs: { start: 3 } });
  expect(composerDocText(composerTextDoc(customStart))).toBe(customStart);

  const bullets = "- one\n* two\n+ three";
  expect(composerTextDoc(bullets).content?.[0]?.type).toBe("bulletList");
  expect(composerDocText(composerTextDoc(bullets))).toBe("- one\n- two\n- three");

  const mixed = "要做：\n1. 一\n2. 二\n   - 细节\n\n完";
  expect(composerDocText(composerTextDoc(mixed))).toBe(mixed);

  const continued = "1. 第一行\n   第二行\n2. 下一条";
  expect(composerDocText(composerTextDoc(continued))).toBe(continued);

  const blankSeparated = "1. 第一项\n\n2. 第二项";
  expect(composerTextDoc(blankSeparated).content).toHaveLength(1);
  expect(composerTextDoc(blankSeparated).content?.[0]?.content).toHaveLength(2);

  const mentionsInList = "1. 先看 [cairn](project:p1)\n2. 再用 [diagnosing-bugs](skill:s1)";
  expect(composerDocText(composerTextDoc(mentionsInList))).toBe(mentionsInList);
});

test("non-list Markdown syntax, bare markers, and numbers stay plain paragraphs", () => {
  const plain = "a_b *c*\n# 不是标题\n> 引用\n1.\n1.5\n-flag\n+1";
  const doc = composerTextDoc(plain);
  expect(doc.content?.every((node) => node.type === "paragraph")).toBe(true);
  expect(composerDocText(doc)).toBe(plain);
  expect(hasComposerRichText(plain)).toBe(false);
  expect(hasComposerRichText("1. first")).toBe(true);
  expect(hasComposerRichText("1. ")).toBe(true);
  expect(hasComposerRichText("- item")).toBe(true);
  expect(hasComposerRichText("看 [cairn](project:p1)")).toBe(true);
});

test("composerTextDoc normalizes CRLF and preserves extra blank lines after lists", () => {
  expect(composerDocText(composerTextDoc("1. 一\r\n2. 二\r\n\r\n正文"))).toBe("1. 一\n2. 二\n\n正文");
  expect(composerDocText(composerTextDoc("1. 一\n\n\n正文"))).toBe("1. 一\n\n\n正文");
});

test("composerTextEnd lands inside the trailing paragraph even when a doc ends in a list", () => {
  expect(composerTextEnd(composerTextDoc(""))).toBe(1);
  expect(composerTextEnd(composerTextDoc("smaller"))).toBe(8);
  expect(composerTextEnd(composerTextDoc("a\nbc"))).toBe(6);
  // doc -> orderedList (+1) -> listItem (+1) -> paragraph (+1) -> "ab" (+2) = 5
  expect(composerTextEnd(composerTextDoc("1. ab"))).toBe(5);
});

test("transformPastedComposerSlice converts plain-text Markdown lists and preserves native list slices", () => {
  const plainSlice = {
    openStart: 1,
    openEnd: 1,
    content: [
      { type: "paragraph", content: [{ type: "text", text: "1. favorite prototype" }] },
      { type: "paragraph", content: [{ type: "text", text: "2. 我点击收起" }] },
    ] satisfies RichNodeJSON[],
  };
  const converted = transformPastedComposerSlice(plainSlice);
  expect(converted.openStart).toBe(0);
  expect(converted.openEnd).toBe(0);
  expect(converted.content?.[0]?.type).toBe("orderedList");
  expect(composerDocText({ type: "doc", content: converted.content })).toBe("1. favorite prototype\n2. 我点击收起");

  const htmlListSlice = {
    openStart: 0,
    openEnd: 0,
    content: [
      {
        type: "bulletList",
        content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "HTML item" }] }] }],
      },
    ] satisfies RichNodeJSON[],
  };
  expect(transformPastedComposerSlice(htmlListSlice)).toBe(htmlListSlice);

  const ordinarySlice = {
    openStart: 1,
    openEnd: 1,
    content: [{ type: "paragraph", content: [{ type: "text", text: "普通文字 # 不是标题" }] }] satisfies RichNodeJSON[],
  };
  expect(transformPastedComposerSlice(ordinarySlice)).toBe(ordinarySlice);
});
