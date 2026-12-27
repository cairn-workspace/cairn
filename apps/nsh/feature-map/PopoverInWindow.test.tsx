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
});

test("off macOS the menu grows out of its button and shrinks back into it, its rows staying until the glass is gone", async () => {
  const app = await visit(machines, { platform: "windows", clock: {}, modules: graphicsCard(true) });
  expect(app.shows("growing-glass")).toBe(true);
  app.clock!.pause();
  await app.keyboard.press("Escape");
  await app.clock!.runFor(60);
  expect(app.shows("place-popover-window")).toBe(true);
  await app.clock!.runFor(400);
  expect(app.shows("place-popover-window")).toBe(false);
  expect(app.shows("growing-glass")).toBe(false);
});

test("a menu opened again while it shrinks stays open", async () => {
  const app = await visit(machines, { platform: "windows", clock: {}, modules: graphicsCard(true) });
  app.clock!.pause();
  await app.keyboard.press("Escape");
  await app.clock!.runFor(60);
  await app.press("place-menu-trigger");
  await app.clock!.runFor(1000);
  expect(app.shows("place-popover-window")).toBe(true);
});

test("with less motion the menu goes in one frame", async () => {
  const app = await visit(machines, { platform: "windows", clock: {}, reducedMotion: true, modules: graphicsCard(true) });
  app.clock!.pause();
  await app.keyboard.press("Escape");
  await app.clock!.runFor(20);
  expect(app.shows("place-popover-window")).toBe(false);
  expect(app.shows("growing-glass")).toBe(false);
});

test("the rows stay hidden until the glass under them is drawn", async () => {
  const app = await visit(machines, { platform: "windows", clock: {}, modules: graphicsCard(true) });
  await app.clock!.runFor(1000);
  expect(app.viewStyle("place-popover-window")!.effectiveOpacity).toBe(0);
});

test("without a graphics card the menu comes and goes in one frame", async () => {
  const app = await visit(machines, { platform: "windows", clock: {}, modules: graphicsCard(false) });
  app.clock!.pause();
  await app.keyboard.press("Escape");
  await app.clock!.runFor(20);
  expect(app.shows("place-popover-window")).toBe(false);
  await app.press("place-menu-trigger");
  await app.clock!.runFor(20);
  expect(app.viewStyle("place-popover-window")!.effectiveOpacity).toBe(1);
  expect(app.shows("growing-glass")).toBe(false);
});
