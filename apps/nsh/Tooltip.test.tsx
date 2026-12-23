import { expect, open, test } from "nsh/test";

test("a tip shows all of a long explanation on more lines instead of cutting it off", async () => {
  const app = await open("./test/tooltip-entry.tsx", { platform: "macos", width: 500, height: 400 });
  await app.hover("short");
  await app.waitUntil(() => (app.layout("tip-short")?.height ?? 0) > 0);
  const line = app.layout("tip-short")!.height;
  await app.hover("long");
  await app.waitUntil(() => (app.layout("tip-long")?.height ?? 0) > 0);
  expect(app.layout("tip-long")!.height).toBeGreaterThan(line * 1.5);
});
