import { type App, expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

async function openDarkPhone(): Promise<App> {
  const app = await open("../../App.tsx", {
    platform: "ios",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: NETWORK,
  });
  await app.waitFor("phone-home");
  await app.waitFor("phone-drawer-btn");
  return app;
}

test("dark-mode slide-over left drawer restores Sidebar 1:1 parity, canonical icons, >=16px chevron, and HIG targets", async () => {
  const app = await openDarkPhone();
  const triggerLayout = app.layout("phone-drawer-btn")!;
  expect(triggerLayout.width).toBeGreaterThanOrEqual(44);
  expect(triggerLayout.height).toBeGreaterThanOrEqual(44);
  expect(app.count("phone-drawer")).toBe(0);

  const edgeLayout = app.layout("phone-drawer-edge-strip")!;
  const chatTabLayout = app.layout("phone-tab-chat")!;
  expect(edgeLayout.y).toBeGreaterThanOrEqual(triggerLayout.y + triggerLayout.height - 1);
  expect(edgeLayout.y + edgeLayout.height).toBeLessThanOrEqual(chatTabLayout.y + 1);

  await app.press("phone-drawer-btn");
  await app.waitFor("phone-drawer");
  expect(app.count("phone-drawer-brand")).toBe(0);
  expect(app.count("phone-drawer-active-card")).toBe(0);

  await app.waitFor("phone-drawer-runners-btn");
  await app.waitFor("phone-drawer-search-btn");
  await app.waitFor("phone-drawer-coordinator");
  await app.waitFor("phone-drawer-all-threads");
  await app.waitFor("phone-drawer-all-threads-chevron");
  await app.waitFor("phone-drawer-new-folder");
  await app.waitFor("phone-drawer-backdrop");
  await app.waitFor("open-settings-btn");
  await app.waitFor("phone-drawer-usage-btn");

  const drawerLayout = app.layout("phone-drawer")!;
  const backdropLayout = app.layout("phone-drawer-backdrop")!;
  expect(drawerLayout.x).toBe(0);
  expect(drawerLayout.width).toBeLessThanOrEqual(340);
  expect(drawerLayout.width).toBeGreaterThan(200);
  expect(backdropLayout.x).toBeGreaterThanOrEqual(drawerLayout.width - 1);
  expect(backdropLayout.width).toBeGreaterThan(40);

  for (const id of [
    "phone-drawer-runners-btn",
    "phone-drawer-search-btn",
    "phone-drawer-usage-btn",
  ]) {
    const box = app.layout(id)!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }

  for (const id of [
    "phone-drawer-coordinator",
    "phone-drawer-all-threads",
    "phone-drawer-new-folder",
    "open-settings-btn",
  ]) {
    const box = app.layout(id)!;
    expect(box.height).toBeGreaterThanOrEqual(44);
  }

  const chevronBox = app.layout("phone-drawer-all-threads-chevron")!;
  expect(chevronBox.width).toBeGreaterThanOrEqual(16);
  expect(chevronBox.height).toBeGreaterThanOrEqual(16);

  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/01-phone-drawer-dark.png").catch(() => undefined);

  await app.press("phone-drawer-backdrop");
  await app.waitUntil(() => app.count("phone-drawer") === 0);
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/02-phone-home-dark.png").catch(() => undefined);

  await app.press("phone-tab-tasks");
  await app.waitFor("phone-tab-view-tasks");
  await app.waitFor("phone-drawer-edge-strip");
  await app.press("phone-drawer-edge-strip");
  await app.waitFor("phone-drawer");

  await app.press("phone-drawer-runners-btn");
  await app.waitUntil(() => app.count("phone-drawer") === 0);
  await app.waitFor("phone-sessions-sheet");
  await app.press("phone-sessions-close");
  await app.waitUntil(() => app.count("phone-sessions-sheet") === 0);

  await app.press("phone-tab-chat");
  await app.waitFor("phone-tab-view-chat");
  await app.press("phone-drawer-btn");
  await app.waitFor("phone-drawer-project-p3");
  await app.press("phone-drawer-project-p3");
  await app.waitFor("conversation-pane");
  await app.waitUntil(() => app.count("phone-drawer") === 0);
});
