import { expect, test } from "nsh/test";
import { FEATURES } from "./map";
import { visit } from "./walk";

const graphicsCard = (there: boolean) => ({ "cairn/native": { "Graphics.hasCard": there } });
const machines = FEATURES.find((feature) => feature.id === "machine-popover")!;

test("on Windows the popover is glass in the app's own window, and Escape or a press outside closes it", async () => {
  const app = await visit(machines, { platform: "windows" });
  expect(app.windowIds().length).toBe(1);
  expect(app.shows("place-popover-window")).toBe(true);
  await app.keyboard.press("Escape");
  await app.waitFor("place-popover-window", { state: "gone" });
  await app.press("place-menu-trigger");
  await app.waitFor("place-popover-window");
  await app.press("popover-outside", { position: { x: 900, y: 600 } });
  await app.waitFor("place-popover-window", { state: "gone" });
});

test("on Windows with a hardware GPU the popover uses the glass shader and opens/closes in one frame", async () => {
  const app = await visit(machines, { platform: "windows", clock: {}, modules: graphicsCard(true) });
  expect(app.shows("place-popover-window")).toBe(true);
  expect(app.viewStyle("place-popover-window")!.effectiveOpacity).toBe(1);
  expect(app.count("glass-fill-shader")).toBeGreaterThan(0);
  app.clock!.pause();
  await app.keyboard.press("Escape");
  await app.clock!.runFor(20);
  expect(app.shows("place-popover-window")).toBe(false);
  await app.press("place-menu-trigger");
  await app.clock!.runFor(20);
  expect(app.shows("place-popover-window")).toBe(true);
  expect(app.viewStyle("place-popover-window")!.effectiveOpacity).toBe(1);
});

test("on Windows without a hardware GPU the popover falls back to frosted blur in one frame", async () => {
  const app = await visit(machines, { platform: "windows", clock: {}, modules: graphicsCard(false) });
  expect(app.shows("place-popover-window")).toBe(true);
  expect(app.viewStyle("place-popover-window")!.effectiveOpacity).toBe(1);
  expect(app.count("glass-fill-shader")).toBe(0);
  expect(app.count("glass-fill-frosted")).toBeGreaterThan(0);
  app.clock!.pause();
  await app.keyboard.press("Escape");
  await app.clock!.runFor(20);
  expect(app.shows("place-popover-window")).toBe(false);
});

test("it hangs off its button, and stays there when the interface is larger", async () => {
  const app = await visit(machines, { platform: "windows" });
  const gap = () => app.layout("place-popover-window")!.y - app.layout("place-menu-trigger")!.y - app.layout("place-menu-trigger")!.height;
  const under = () => gap() === 8 && app.layout("place-popover-window")!.x === app.layout("place-menu-trigger")!.x;
  await app.waitUntil(under);
  await app.keyboard.press("ctrl+=");
  await app.waitUntil(under);
});

test("on macOS it keeps a window of its own", async () => {
  const app = await visit(machines);
  expect(app.windowIds().length).toBe(2);
  expect(app.count("glass-fill-shader")).toBe(0);
  expect(app.count("glass-fill-frosted")).toBe(0);
});
