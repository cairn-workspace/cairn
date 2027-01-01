import { expect, test } from "nsh/test";
import { open } from "./open-app";

test("a closed reveal that appears moves nothing around it, and still opens with an animation", async () => {
  const app = await open("./reveal-placing-entry.tsx", { platform: "macos", width: 400, height: 300 });
  await app.press("place");
  await app.wait(300);
  expect(app.texts("asked")).toEqual(["0"]);
  await app.press("open");
  await app.wait(400);
  expect(app.texts("asked")).toEqual(["1"]);
  expect(app.layout("reveal")!.height).toBe(40);
});
