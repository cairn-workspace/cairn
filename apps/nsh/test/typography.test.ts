import { expect, test } from "nsh/test";
import { formatBytes, NBSP, nbUnit } from "../src/lib/format";
import { opticalCenterPadding, TYPE } from "../src/ui/typography-tokens";

test("nbUnit and formatBytes join numbers and units with a non-breaking space", () => {
  expect(nbUnit(128, "GB")).toBe(`128${NBSP}GB`);
  expect(formatBytes(0)).toBe(`0${NBSP}B`);
  expect(formatBytes(512)).toBe(`512${NBSP}B`);
  expect(formatBytes(2048)).toBe(`2${NBSP}KB`);
  expect(formatBytes(5 * 1024 * 1024)).toBe(`5${NBSP}MB`);
  expect(formatBytes(3 * 1024 ** 3)).toBe(`3${NBSP}GB`);
});

test("opticalCenterPadding shifts centered CJK headings ending in full-width punctuation", () => {
  expect(opticalCenterPadding("你好，今天想推进什么？", 28, 40)).toEqual({
    paddingLeft: 54,
    paddingRight: 40,
  });
  expect(opticalCenterPadding("Hello?", 28, 40)).toEqual({
    paddingLeft: 40,
    paddingRight: 40,
  });
  expect(opticalCenterPadding("准备处理 cairn", 28, 40)).toEqual({
    paddingLeft: 40,
    paddingRight: 40,
  });
});

test("display TYPE tokens pair tight leading with negative tracking", () => {
  const displayTokens = [
    TYPE.heroWelcome,
    TYPE.heroDisplay,
    TYPE.heroCompact,
    TYPE.metricLarge,
    TYPE.pageTitle,
    TYPE.metricPage,
    TYPE.headingLarge,
    TYPE.metricMedium,
  ];
  for (const token of displayTokens) {
    expect(token.includes("tracking-[-")).toBe(true);
  }
});
