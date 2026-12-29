import { expect, open, test } from "nsh/test";
import { SCENE_BEATS_MS } from "../../src/lib/scene-script";

const B = SCENE_BEATS_MS;
const show = (locale: "zh" | "en", width = 1240) =>
  open(`./test/product-scene-${locale}-entry.tsx`, { platform: "macos", width, height: 760, clock: {}, network: {} });

test("one message starts four tasks beside the four already there, and every one stays on screen to the end", async () => {
  const app = await show("zh");
  await app.waitFor("product-scene");
  const rows = () => (JSON.stringify(app.layoutTree()).match(/"task-row-/g) ?? []).length;
  await app.wait(400);
  expect(rows()).toBe(4);
  await app.wait(B.rest);
  expect(rows()).toBe(8);
  expect(app.shows("进行中")).toBe(true);
  await app.wait(B.answered - B.rest);
  expect(rows()).toBe(8);
  expect(app.shows("page-card-picture")).toBe(false);
  expect(app.shows("reply-stat")).toBe(true);
});

test("a thought stays where it was once it is over", async () => {
  const app = await show("zh");
  await app.waitFor("product-scene");
  await app.wait(B.closing + 500);
  const said = () => app.texts().join(" ");
  expect(said()).toContain("思考中");
  for (let at = B.closing + 500; at < B.answered + 1000; at += 400) {
    await app.wait(400);
    expect(/思考中|思考了/.test(said())).toBe(true);
  }
  expect(said()).toContain("思考了");
  expect(said()).toContain("用时");
});

test("the finished task opens on the right, and the story starts again", async () => {
  const app = await show("zh");
  await app.waitFor("product-scene");
  await app.wait(B.opened + 600);
  expect(app.shows("task-thread-tab-signups")).toBe(true);
  await app.wait(7500);
  expect(app.shows("task-thread-tab-signups")).toBe(false);
  expect(app.shows("task-row-signups")).toBe(false);
});

test("an English visitor reads no Chinese in the window", async () => {
  const app = await show("en");
  await app.waitFor("product-scene");
  for (const pause of [400, B.think, B.rest, B.firstBack - B.rest, B.opened - B.firstBack]) {
    await app.wait(pause);
    expect(app.texts().filter((text) => /[\u4e00-\u9fff]/.test(text))).toEqual([]);
  }
});

test("a paused window stays where it is, and goes on from there", async () => {
  const app = await show("zh");
  await app.waitFor("product-scene");
  const rows = () => (JSON.stringify(app.layoutTree()).match(/"task-row-/g) ?? []).length;
  await app.wait(400);
  await app.press("scene-pause");
  await app.wait(B.rest * 2);
  expect(rows()).toBe(4);
  await app.press("scene-pause");
  await app.wait(B.rest);
  expect(rows()).toBe(8);
});

test("a narrow page keeps the conversation and drops the side columns", async () => {
  const app = await show("zh", 400);
  await app.waitFor("product-scene");
  expect(app.shows("sidebar")).toBe(false);
  expect(app.shows("tasks-tab")).toBe(false);
});
