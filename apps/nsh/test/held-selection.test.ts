import { expect, test } from "nsh/test";
import { selectedRange } from "../src/lib/held-selection";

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
