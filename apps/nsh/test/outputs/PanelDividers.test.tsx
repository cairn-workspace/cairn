import { expect, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { openChinese as open } from "../open-app";

test("one line parts the sidebar from the expanded panel", async () => {
  const app = await open("../../App.tsx", { platform: "macos", width: 1280, height: 820, storage: SIGNED_IN, network: NETWORK });
  await app.waitFor("right-toggle-btn");
  await app.press("right-toggle-btn");
  await app.waitFor("right-expand-btn");
  await app.press("right-expand-btn");
  await new Promise((done) => setTimeout(done, 900));
  expect(app.layout("right-panel-divider")?.x).toBe(app.layout("sidebar-divider")?.x);
});
