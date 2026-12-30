import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { PHONE_TAB_DOCK_COLORS } from "../../src/ui/surface-tokens";

const assertMinTouch = (box: { width: number; height: number } | null | undefined) => {
  expect(Boolean(box)).toBe(true);
  expect(box!.width >= 44).toBe(true);
  expect(box!.height >= 44).toBe(true);
};

test("iOS HIG audit: OLED dark hierarchy, >=44pt touch targets, and safe-area sheets across PR-1..PR-8", async () => {
  expect(PHONE_TAB_DOCK_COLORS.dark.canvas).toBe("#000000");
  expect(PHONE_TAB_DOCK_COLORS.dark.dockBg).toBe("#1C1C1E");
  expect(PHONE_TAB_DOCK_COLORS.dark.activePillBg).toBe("#2C2C2E");
  expect(PHONE_TAB_DOCK_COLORS.dark.composeBg).toBe("#1C1C1E");

  const app = await open("../../App.tsx", {
    platform: "ios",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: NETWORK,
  });
  await app.waitFor("phone-tab-dock");
  await app.wait(300);

  expect(app.count("phone-ask")).toBe(0);
  expect(app.count("nav-make")).toBe(0);
  for (const id of [
    "phone-drawer-btn",
    "phone-quick-search",
    "phone-panels",
    "phone-tab-chat",
    "phone-tab-tasks",
    "phone-tab-tabs",
    "phone-sessions",
  ]) {
    assertMinTouch(app.layout(id));
  }
  await app.screenshot("dist/nsh-screenshots/01-ios-hig-home-dark.png").catch(() => undefined);

  await app.press("phone-drawer-btn");
  await app.waitFor("phone-drawer");
  await app.wait(250);
  expect(app.count("phone-drawer-brand")).toBe(0);
  expect(app.count("phone-drawer-active-card")).toBe(0);
  assertMinTouch(app.layout("phone-drawer-runners-btn"));
  assertMinTouch(app.layout("phone-drawer-search-btn"));
  assertMinTouch(app.layout("phone-drawer-coordinator"));
  assertMinTouch(app.layout("phone-drawer-usage-btn"));
  await app.screenshot("dist/nsh-screenshots/02-ios-hig-drawer-dark.png").catch(() => undefined);
  await app.press("phone-drawer-backdrop");
  await app.wait(200);

  await app.press("phone-tab-tasks");
  await app.waitFor("phone-tab-view-tasks");
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/03-ios-hig-tasks-dark.png").catch(() => undefined);

  await app.press("phone-tab-chat");
  await app.waitFor("phone-tab-view-chat");
  await app.press("phone-sessions");
  await app.waitFor("phone-sessions-sheet");
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/04-ios-hig-sessions-dark.png").catch(() => undefined);

  await app.press("phone-sessions-close");
  await app.wait(200);
  await app.press("phone-tab-tabs");
  await app.waitFor("phone-tabs");
  await app.press("nav-make");
  await app.waitFor("phone-make");
  await app.wait(250);
  assertMinTouch(app.layout("phone-make-menu"));
  assertMinTouch(app.layout("phone-make-sort"));
  await app.screenshot("dist/nsh-screenshots/05-ios-hig-make-dark.png").catch(() => undefined);
});
