import { type App, expect, open, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "./feature-map/world";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

async function openDarkPhone(): Promise<App> {
  const app = await open("./App.tsx", {
    platform: "ios",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: NETWORK,
  });
  await app.waitFor("phone-home");
  await app.waitFor("phone-drawer-btn");
  return app;
}

test("dark-mode slide-over left workspace drawer meets PR-2 layout and Apple iOS HIG targets", async () => {
  const app = await openDarkPhone();
  const triggerLayout = app.layout("phone-drawer-btn")!;
  expect(triggerLayout.width).toBeGreaterThanOrEqual(44);
  expect(triggerLayout.height).toBeGreaterThanOrEqual(44);
  expect(app.count("phone-drawer")).toBe(0);

  await app.press("phone-drawer-btn");
  await app.waitFor("phone-drawer");
  await app.waitFor("phone-drawer-brand");
  await app.waitFor("phone-drawer-active-card");
  await app.waitFor("phone-drawer-all-threads");
  await app.waitFor("phone-drawer-new-folder");
  await app.waitFor("phone-drawer-backdrop");
  await app.waitFor("open-settings-btn");

  const drawerLayout = app.layout("phone-drawer")!;
  const backdropLayout = app.layout("phone-drawer-backdrop")!;
  expect(drawerLayout.x).toBe(0);
  expect(drawerLayout.width).toBeLessThanOrEqual(340);
  expect(drawerLayout.width).toBeGreaterThan(200);
  expect(backdropLayout.x).toBeGreaterThanOrEqual(drawerLayout.width - 1);
  expect(backdropLayout.width).toBeGreaterThan(40);

  for (const id of [
    "phone-drawer-active-card",
    "phone-drawer-all-threads",
    "phone-drawer-new-folder",
    "open-settings-btn",
  ]) {
    const box = app.layout(id)!;
    expect(box.height).toBeGreaterThanOrEqual(44);
  }

  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/01-phone-drawer-dark.png").catch(() => undefined);

  await app.press("phone-drawer-backdrop");
  await app.waitUntil(() => app.count("phone-drawer") === 0);
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/02-phone-home-dark.png").catch(() => undefined);

  await app.press("phone-drawer-btn");
  await app.waitFor("phone-drawer-project-p3");
  await app.press("phone-drawer-project-p3");
  await app.waitFor("conversation-pane");
  await app.waitUntil(() => app.count("phone-drawer") === 0);
});
