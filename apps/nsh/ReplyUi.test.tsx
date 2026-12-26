import { type App, expect, open, test } from "nsh/test";

const count = (app: App) => app.texts()[app.texts().indexOf("微调") + 1];
const launch = () => open("./test/reply-ui-entry.tsx", { platform: "macos", width: 700, height: 1500 });

test("a control works while the reply is being written, and keeps its value as the reply grows and ends", async () => {
  const app = await launch();
  await app.waitFor("reply-counter-more");
  expect(app.shows("reply-waiting")).toBe(true);
  await app.press("reply-counter-more");
  await app.press("reply-counter-more");
  expect(count(app)).toBe("9");
  await app.press("grow");
  await app.waitFor("675 g");
  expect(count(app)).toBe("9");
  await app.press("grow");
  await app.waitFor("一共 9 个。");
  await app.press("finish");
  await app.waitUntil(() => !app.shows("live-reply"));
  expect(app.shows("reply-waiting")).toBe(false);
  expect(count(app)).toBe("9");
  expect(app.shows("一共 9 个。")).toBe(true);
});

test("dragging the slider changes everything that uses its value", async () => {
  const app = await launch();
  await app.waitFor("reply-slider");
  await app.press("grow");
  await app.waitFor("525 g");
  await app.drag("label:做几个", { x: 600, y: 0 });
  await app.waitFor("1800 g");
  expect(count(app)).toBe("24");
});

test("tabs, steps and checkboxes need no state of their own", async () => {
  const app = await launch();
  await app.press("grow");
  await app.press("grow");
  await app.waitFor("reply-steps");
  await app.press("reply-tab-空气炸锅");
  expect(app.shows("180 度")).toBe(true);
  expect(app.shows("220 度")).toBe(false);
  await app.press("reply-step-next");
  expect(app.shows("第 2 步，共 2 步")).toBe(true);
  expect(app.shows("发 1 小时")).toBe(true);
  await app.press("reply-check-买酵母");
  await app.press("finish");
  await app.waitUntil(() => !app.shows("live-reply"));
});

test("a copied reply reads as words, not as markup", async () => {
  const app = await launch();
  await app.press("grow");
  await app.press("grow");
  await app.waitFor("reply-steps");
  const copied = app.texts().at(-1) ?? "";
  expect(copied).toContain("贝果配方");
  expect(copied).toContain("一共 7 个。");
  expect(copied).not.toContain("<");
  expect(copied).not.toContain("useState");
});

test("the next reply gets its own components where the last one had others", async () => {
  const app = await launch();
  await app.press("grow");
  await app.press("grow");
  await app.waitFor("reply-tab-烤箱");
  await app.press("other");
  await app.waitFor("开火");
  expect(app.shows("reply-step-next")).toBe(true);
  expect(app.shows("关火")).toBe(false);
});

test("reaching for a control in a growing reply holds the page, reading its words does not", async () => {
  const app = await launch();
  await app.waitFor("reply-slider");
  await app.hover("按 7 个算：");
  expect(app.shows("held")).toBe(false);
  await app.hover("reply-slider");
  expect(app.shows("held")).toBe(true);
});

test("button hierarchy renders inline ghost actions and footer reset/draft/send controls", async () => {
  const app = await launch();
  await app.waitFor("reply-counter-more");
  await app.press("reply-counter-more");
  await app.press("reply-counter-more");
  expect(count(app)).toBe("9");
  await app.press("grow");
  await app.press("grow");
  await app.press("finish");
  await app.waitFor("reply-button-重置");
  expect(app.shows("reply-button-复制")).toBe(true);
  expect(app.shows("reply-button-查看文件")).toBe(true);
  expect(app.shows("reply-button-填入草稿")).toBe(true);
  expect(app.shows("reply-button-直接发送")).toBe(true);
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR;
  if (shotDir) {
    await app.screenshot(`${shotDir}/01-reply-ui-actions-light.png`);
  }
  await app.press("reply-button-重置");
  expect(count(app)).toBe("7");
});
