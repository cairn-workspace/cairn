import { expect, test } from "nsh/test";
import type { TextViewDocument } from "nsh/base";
import {
  clearPreview,
  findSelected,
  type HeldText,
  heldRangeOf,
  markSelectedDocument,
  previewSelected,
  registerHeldText,
  selectedRange,
} from "../src/lib/held-selection";

const cut = (plain: string, selected: string, start?: number, near?: number) => {
  const range = selectedRange(plain, selected, start, near);
  return range && plain.slice(range.start, range.end);
};

test("the selected words are found where they stand", () => {
  expect(cut("先检查，再发布", "检查")).toBe("检查");
  expect(selectedRange("发布前检查，发布后再检查", "检查", 10)).toEqual({ start: 10, end: 12 });
  expect(selectedRange("发布前检查，发布后再检查", "检查", undefined, 0.9)).toEqual({ start: 10, end: 12 });
  expect(selectedRange("发布前检查，发布后再检查", "检查", undefined, 0.1)).toEqual({ start: 3, end: 5 });
});

test("line breaks of a copy do not matter", () => {
  expect(cut("第一段\n第二段", "一段\n\n第二")).toBe("一段\n第二");
});

test("a selection across several texts marks the part in each", () => {
  const selected = "末尾\n\n中间一段\n\n开头";
  expect(cut("前文末尾", selected)).toBe("末尾");
  expect(cut("中间一段", selected)).toBe("中间一段");
  expect(cut("开头后文", selected)).toBe("开头");
});

test("words that are not in the text mark nothing", () => {
  expect(selectedRange("完全不同", "abc")).toBe(null);
  expect(selectedRange("", "abc")).toBe(null);
  expect(selectedRange("文字", "  ")).toBe(null);
});

test("large selections across paragraphs and bulleted or numbered lists match", () => {
  const plain =
    "First paragraph explains the layout.\n\nBullet one covers inline code.\nBullet two covers file names.\n\nSecond paragraph summarizes the result.";
  const bulleted =
    "First paragraph explains the layout.\n\n• Bullet one covers inline code.\n• Bullet two covers file names.\n\nSecond paragraph summarizes the result.";
  expect(cut(plain, bulleted)).toBe(plain);

  const numbered =
    "First paragraph explains the layout.\n\n1. Bullet one covers inline code.\n2. Bullet two covers file names.\n\nSecond paragraph summarizes the result.";
  expect(cut(plain, numbered)).toBe(plain);

  const partial =
    "explains the layout.\n\n• Bullet one covers inline code.\n• Bullet two covers";
  expect(cut(plain, partial)).toBe(
    "explains the layout.\n\nBullet one covers inline code.\nBullet two covers",
  );
});

test("large selections with mismatched middle content still match from first to last line", () => {
  const plain = "Alpha intro sentence.\n\nCustom widget text\n\nOmega closing sentence.";
  const selected = "Alpha intro sentence.\n\n\uFFFC\n\nOmega closing sentence.";
  expect(cut(plain, selected)).toBe(plain);
});

test("findSelected falls back when pageBounds is missing for a large selection", async () => {
  const plain = "A long paragraph selected across multiple lines without page bounds reported.";
  const entry: HeldText = {
    plain: () => plain,
    view: () => undefined,
  };
  const unregister = registerHeldText(entry);
  try {
    const found = await findSelected({ text: plain });
    found.show();
    expect(heldRangeOf(entry)).toEqual({ start: 0, end: plain.length });
    found.release();
    expect(heldRangeOf(entry)).toBe(null);
  } finally {
    unregister();
  }
});

test("previewSelected shows live highlight during drag and hands off to findSelected", async () => {
  const plain = "Select these words smoothly from the start.";
  const entry: HeldText = {
    plain: () => plain,
    view: () => undefined,
  };
  const unregister = registerHeldText(entry);
  try {
    await previewSelected({ text: "these words", start: 7 });
    expect(heldRangeOf(entry)).toEqual({ start: 7, end: 18 });

    const found = await findSelected({ text: "these words smoothly", start: 7 });
    found.show();
    expect(heldRangeOf(entry)).toEqual({ start: 7, end: 27 });

    clearPreview();
    expect(heldRangeOf(entry)).toEqual({ start: 7, end: 27 });

    found.release();
    expect(heldRangeOf(entry)).toBe(null);
  } finally {
    clearPreview();
    unregister();
  }
});

test("markSelectedDocument converts overlapping inline code and marks overlapping mentions", () => {
  const doc: TextViewDocument = {
    blocks: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Open " },
          { type: "code", code: "held-selection.ts" },
          { type: "text", text: " and " },
          {
            type: "custom",
            name: "mention",
            text: "@transcript-quote.ts",
            data: { kind: "attachment", id: "f1", label: "transcript-quote.ts" },
          },
          { type: "text", text: " or " },
          { type: "code", code: "outside.ts" },
        ],
      },
    ],
  };
  const plain = "Open held-selection.ts and @transcript-quote.ts or outside.ts";
  const range = { start: 9, end: 47 };
  const marked = markSelectedDocument(doc, plain, range, "mention");
  const paragraph = marked.blocks[0];
  expect(paragraph?.type).toBe("paragraph");
  if (paragraph?.type === "paragraph") {
    expect(paragraph.content[1]).toEqual({ type: "code", code: "held" });
    expect(paragraph.content[2]).toEqual({
      type: "textStyle",
      content: [{ type: "text", text: "-selection.ts" }],
    });
    expect(paragraph.content[4]).toEqual({
      type: "custom",
      name: "mention",
      text: "@transcript-quote.ts",
      data: { kind: "attachment", id: "f1", label: "transcript-quote.ts", highlighted: true },
    });
    expect(paragraph.content[6]).toEqual({ type: "code", code: "outside.ts" });
  }
});
