import { expect, test } from "nsh/test";
import { composerShape, PILL_TEXT_MIN_PX } from "../src/lib/composer-shape";

const at = (over: Partial<Parameters<typeof composerShape>[0]>) => composerShape({ text: "", slot: 500, crowded: false, overflow: null, ...over });

test("one line only where the words have room", () => {
  expect(at({ slot: PILL_TEXT_MIN_PX })).toBe("pill");
  expect(at({ slot: PILL_TEXT_MIN_PX - 1 })).toBe("box");
});

test("files, a quote, a question or speech need the box", () => {
  expect(at({ crowded: true })).toBe("box");
});

test("a second line needs the box, while a single-line list prefix stays a pill", () => {
  expect(at({ text: "第一行\n第二行" })).toBe("box");
  expect(at({ text: "- 买牛奶" })).toBe("pill");
  expect(at({ text: "1. 测试" })).toBe("pill");
  expect(at({ text: "1. 第一\n2. 第二" })).toBe("box");
  expect(at({ text: "-5 度" })).toBe("pill");
});

test("words that ran over the line keep the box until clearly fewer are left", () => {
  const overflow = { units: 60, slot: 500 };
  expect(at({ text: "字".repeat(30), overflow })).toBe("box");
  expect(at({ text: "字".repeat(29), overflow })).toBe("box");
  expect(at({ text: "字".repeat(28), overflow })).toBe("pill");
  expect(at({ text: "", overflow })).toBe("pill");
});

test("a wider window lets the same words back on one line", () => {
  const overflow = { units: 60, slot: 400 };
  expect(at({ text: "字".repeat(30), slot: 400, overflow })).toBe("box");
  expect(at({ text: "字".repeat(30), slot: 600, overflow })).toBe("pill");
});
