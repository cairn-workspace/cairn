import { expect, test } from "nsh/test";
import { FEATURES } from "./map";
import { visit } from "./walk";

const placed = (app: Awaited<ReturnType<typeof visit>>, id: string) => JSON.stringify(app.layoutTree()).includes(`"${id}"`);

test("the welcome page plays one real round: thinking, four tasks, two reported back, a chart and a trip card", async () => {
  const app = await visit(FEATURES.find((one) => one.id === "sign-in")!);
  await app.waitFor("welcome-scene", { timeout: 6000 });
  expect(app.shows("reply-stat")).toBe(false);
  await app.waitUntil(() => app.texts().some((text) => /思考中|思考了/.test(text)), { timeout: 8000 });
  await app.waitUntil(() => placed(app, "reply-stat"), { timeout: 30_000 });
  expect(app.shows("page-card-picture")).toBe(false);
  for (const id of ["signups", "trip"]) expect(placed(app, `open-mention-${id}`)).toBe(true);
});

test("the desktop guide advances through models, tools, permissions, and start", async () => {
  const app = await visit(FEATURES.find((one) => one.id === "onboarding")!);
  await app.press("onboard-next-btn");
  await app.press("onboard-next-btn");
  await app.waitFor("允许 Cairn 操作本机");
  await app.press("onboard-next-btn");
  await app.waitFor("准备就绪");
  await app.waitFor("进入 Cairn");
  await app.press("onboard-next-btn");
  await app.waitUntil(() => !app.shows("onboarding-overlay"));
});
