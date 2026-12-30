import { expect, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const DARK_STORAGE = {
  ...SIGNED_IN,
  [STORAGE_KEYS.APPEARANCE]: "dark",
};

test("dark mode renders coordinator main, settings sections, and sheets cleanly", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 1280,
    height: 820,
    storage: DARK_STORAGE,
    network: NETWORK,
  });

  await app.waitFor("open-settings-btn");
  await pause(400);
  await app.screenshot("dist/nsh-screenshots/01-dark-coordinator-main.png").catch(() => undefined);

  await app.press("open-settings-btn");
  await app.waitFor("account-menu-feedback");
  await app.press("account-menu-feedback");
  await app.waitFor("feedback-sheet");
  await pause(250);
  await app.screenshot("dist/nsh-screenshots/08-dark-feedback-sheet.png").catch(() => undefined);
  await app.keyboard.press("Escape");
  await pause(200);

  await app.press("open-settings-btn");
  await app.waitFor("account-menu-settings");
  await app.press("account-menu-settings");
  await app.waitFor("settings-nav-models");
  const settings = app.window("settings");

  await app.press("settings-nav-models");
  await pause(300);
  await settings.screenshot("dist/nsh-screenshots/02-dark-settings-models.png").catch(() => undefined);

  if (app.shows("provider-add")) {
    await app.press("provider-add");
    await pause(300);
    await settings.screenshot("dist/nsh-screenshots/02b-dark-add-provider-sheet.png").catch(() => undefined);
    await app.keyboard.press("Escape");
    await pause(200);
  }

  await app.press("settings-nav-machines");
  await pause(300);
  await settings.screenshot("dist/nsh-screenshots/03-dark-settings-machines.png").catch(() => undefined);

  await app.press("settings-nav-usage");
  await pause(300);
  await settings.screenshot("dist/nsh-screenshots/04-dark-settings-usage.png").catch(() => undefined);

  await app.press("settings-nav-automations");
  await pause(300);
  await settings.screenshot("dist/nsh-screenshots/05-dark-settings-automations.png").catch(() => undefined);

  await app.press("settings-nav-advanced");
  await app.waitFor("settings-nav-secrets");
  await app.press("settings-nav-secrets");
  await pause(300);
  await settings.screenshot("dist/nsh-screenshots/06-dark-settings-secrets.png").catch(() => undefined);

  await app.press("settings-nav-advanced");
  await app.waitFor("settings-nav-voice");
  await app.press("settings-nav-voice");
  await pause(300);
  await settings.screenshot("dist/nsh-screenshots/07-dark-settings-voice.png").catch(() => undefined);

  expect(app.shows("settings-nav-models")).toBe(true);
});

test("dark mode renders onboarding flow cleanly", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "dark",
    width: 1120,
    height: 760,
    storage: {
      [STORAGE_KEYS.APPEARANCE]: "dark",
    },
    network: NETWORK,
  });

  await pause(500);
  await app.screenshot("dist/nsh-screenshots/09-dark-onboarding.png").catch(() => undefined);
  expect(app.windowIds().length).toBeGreaterThan(0);
});
