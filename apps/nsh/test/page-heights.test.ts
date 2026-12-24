import { expect, test } from "nsh/test";
import { createPageHeights } from "../src/lib/page-heights";

function storage() {
  const items = new Map<string, string>();
  return {
    getItem: async (key: string) => items.get(key) ?? null,
    setItem: async (key: string, value: string) => void items.set(key, value),
  };
}

test("a page keeps its height after the app starts again", async () => {
  const disk = storage();
  await createPageHeights(disk).keep("report", 412);
  const next = createPageHeights(disk);
  await next.load();
  expect(next.of("report")).toBe(412);
});

test("only the latest pages are remembered", async () => {
  const disk = storage();
  const heights = createPageHeights(disk);
  for (let n = 0; n <= 300; n++) await heights.keep(`p${n}`, n);
  expect(heights.of("p0")).toBe(undefined);
  expect(heights.of("p300")).toBe(300);
});
