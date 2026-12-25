import { expect, open, test } from "nsh/test";
import { FEATURES } from "./map";
import { visit } from "./walk";
import { STORAGE_KEYS } from "../src/lib/storage-keys";

const WIDTH = 900;
const show = (line: string) =>
  open(`../test/notice-corner-${line}-entry.tsx`, { platform: "macos", width: WIDTH, height: 500, clock: {}, storage: { [STORAGE_KEYS.APP_VERSION]: "0.1.9" }, network: {} });


async function maybeShoot(app: Awaited<ReturnType<typeof open>>, name: string) {
  const path = `dist/nsh-screenshots/${name}.png`;
  if (process.env.NSH_SHOT_DIR || process.env.CAIRN_SHOT_DIR) {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
    return;
  }
  try {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
  }
}

const inCorner = (box: { x: number; y: number; width: number }) => {
  expect(Math.round(WIDTH - box.x - box.width)).toBe(12);
};

test("a notice sits in the top-right corner, on one line", async () => {
  const app = await show("short");
  await app.waitFor("toast-banner");
  await app.wait(400);
  const box = app.layout("toast-banner")!;
  inCorner(box);
  expect(box.height).toBe(36);
  await app.press("toast-close");
  await app.wait(400);
  expect(app.shows("toast-banner")).toBe(false);
});

test("a long success line stays one line and slides, a long error shows every word", async () => {
  const slides = await show("long");
  await slides.waitFor("toast-banner");
  await slides.wait(400);
  inCorner(slides.layout("toast-banner")!);
  expect(slides.layout("toast-banner")!.height).toBe(36);
  expect(slides.layout("toast-banner")!.width).toBe(400);
  const wraps = await show("error");
  await wraps.wait(800);
  await wraps.waitFor("toast-banner");
  await wraps.wait(400);
  inCorner(wraps.layout("toast-banner")!);
  expect(wraps.layout("toast-banner")!.height).toBeGreaterThan(40);
  await maybeShoot(wraps, "notice-corner-error");
});

test("connection, update and toast share one corner and do not cover each other", async () => {
  const app = await show("all");
  await app.waitFor("updated-notice");
  await app.wait(400);
  const boxes = ["connection-notice", "updated-notice", "toast-banner"].map((id) => app.layout(id)!);
  boxes.forEach(inCorner);
  expect(boxes[1]!.y - boxes[0]!.y - boxes[0]!.height).toBe(8);
  expect(boxes[2]!.y - boxes[1]!.y - boxes[1]!.height).toBe(8);
  await maybeShoot(app, "notice-corner-all");
});

test("in the app a notice stays in the conversation's own title bar and covers neither the title nor the right panel", async () => {
  const app = await visit(FEATURES.find((one) => one.id === "toast")!);
  await app.wait(600);
  const box = app.layout("toast-banner")!;
  const toolbar = app.layout("right-tab-track")!;
  expect(box.y).toBe(8);
  expect(box.x + box.width).toBeLessThan(toolbar.x);
  expect(box.x).toBeGreaterThan(app.layout("sidebar")!.width + 100);
  await maybeShoot(app, "notice-corner-in-app");
});
