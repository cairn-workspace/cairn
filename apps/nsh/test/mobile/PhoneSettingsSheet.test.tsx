import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";

const SHOT_DIR = "dist/nsh-screenshots";

async function openDarkPhone() {
  const app = await open("../../App.tsx", {
    platform: "ios",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: NETWORK,
  });
  await app.waitFor("phone-home");
  return app;
}

test("Settings opens as a dark modal sheet over a dimmed conversation with HIG targets", async () => {
  const app = await openDarkPhone();
  await app.waitFor("phone-drawer-btn");
  await app.press("phone-drawer-btn");
  await app.waitFor("open-settings-btn");
  await app.press("open-settings-btn");
  await app.waitFor("phone-settings");

  expect(app.shows("phone-settings-grabber")).toBe(true);
  expect(app.shows("phone-settings-title")).toBe(true);
  expect(app.shows("phone-settings-done")).toBe(true);
  expect(app.shows("phone-settings-account-card")).toBe(true);
  expect(app.shows("phone-settings-group-account")).toBe(true);
  expect(app.shows("phone-settings-group-usage")).toBe(true);
  expect(app.shows("phone-settings-extra-usage")).toBe(true);
  expect(app.shows("phone-settings-usage-note")).toBe(true);
  expect(app.shows("phone-settings-group-advanced")).toBe(true);

  expect(app.shows("settings-nav-remote")).toBe(false);
  expect(app.shows("settings-nav-skills")).toBe(false);
  expect(app.shows("settings-nav-web-search")).toBe(false);
  expect(app.shows("settings-nav-secrets")).toBe(false);
  expect(app.shows("settings-nav-git")).toBe(false);

  const sheetBox = app.layout("phone-settings")!;
  expect(sheetBox.y).toBeGreaterThan(80);

  for (const id of [
    "phone-settings-done",
    "phone-settings-account-card",
    "settings-nav-general",
    "settings-nav-models",
    "settings-nav-machines",
    "settings-nav-apps",
    "settings-nav-usage",
    "phone-settings-extra-usage",
    "settings-nav-advanced",
  ]) {
    const box = app.layout(id)!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.width).toBeGreaterThanOrEqual(44);
  }

  await app.screenshot(`${SHOT_DIR}/ios-pr7-settings-sheet.png`).catch(() => undefined);

  await app.press("settings-nav-advanced");
  await app.waitFor("phone-settings-advanced");
  await app.waitUntil(() => app.count("phone-settings") === 0);
  await app.press("settings-nav-git");
  await app.waitFor("phone-settings-git");
  await app.press("phone-back");
  await app.waitFor("phone-settings-advanced");
  await app.press("phone-back");
  await app.waitFor("phone-settings");

  await app.press("phone-settings-done");
  await app.waitUntil(() => app.count("phone-settings") === 0);
  expect(app.shows("phone-home")).toBe(true);
});
