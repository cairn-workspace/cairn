import { expect, test } from "nsh/test";
import {
  CONVERSATION_MEASURE,
  DISPLAY_HEADING,
  MARKDOWN_TYPOGRAPHY_STYLES,
  NBSP,
  opticalCenterStyle,
  PROSE_TYPOGRAPHY,
  TABULAR_NUMS_STYLE,
} from "../src/ui/typography-tokens";

test("opticalCenterStyle offsets centered CJK headings ending in full-width punctuation", () => {
  expect(opticalCenterStyle("你好，今天想推进什么？", 28)).toEqual({ paddingLeft: 14 });
  expect(opticalCenterStyle("可以开始了。", 38)).toEqual({ paddingLeft: 19 });
  expect(opticalCenterStyle("欢迎使用 Cairn", 42)).toBeUndefined();
  expect(opticalCenterStyle("Hi, what would you like to move forward today?", 28)).toBeUndefined();
});

test("typography tokens enforce measure, prose/trace hierarchy, inline code x-height, and tabular numerals", () => {
  expect(NBSP).toBe("\u00a0");
  expect(TABULAR_NUMS_STYLE).toEqual({ fontVariant: ["tabular-nums"] });
  expect(CONVERSATION_MEASURE.containerPx).toBe(760);
  expect(CONVERSATION_MEASURE.prosePx).toBe(680);
  expect(PROSE_TYPOGRAPHY.reading).toBe("text-[15px] leading-[24px]");
  expect(PROSE_TYPOGRAPHY.trace).toBe("text-[13px] leading-[18px]");
  expect(MARKDOWN_TYPOGRAPHY_STYLES.code).toEqual({ fontSize: 13 });
  expect(DISPLAY_HEADING.hero).toContain("tracking-[-0.025em]");
});
