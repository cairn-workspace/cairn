import { expect, test } from "nsh/test";
import { isClipped } from "./src/ui/clipped-text";
import { open } from "./test/open-app";

test("a text counts as cut only when the drawn line is shorter than it", () => {
  expect(isClipped("someone.with.a.long.name@example.com", [{ text: "someone.with.a.l" }])).toBe(true);
  expect(isClipped("someone@example.com", [{ text: "someone@example.com" }])).toBe(false);
  expect(isClipped("someone@example.com", [])).toBe(false);
});

test("a text that fits has no tooltip", async () => {
  const app = await open("./test/clipped-text-entry.tsx", { platform: "macos", width: 400, height: 200 });
  await app.waitFor("clipped-short");
  await app.hover("clipped-short");
  await app.wait(600);
  expect(app.shows("clipped-text-tip")).toBe(false);
});
