import { expect, open, test } from "nsh/test";

test("a list follows a style that changes after it is shown", async () => {
  const app = await open("./test/app-scroll-entry.tsx", { platform: "macos", width: 300, height: 400 });
  await app.waitUntil(() => app.layout("list")?.height === 100);
  await app.press("taller");
  await app.waitUntil(() => app.layout("list")?.height === 180);
  expect(app.layout("list")!.height).toBe(180);
});
