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
  await app.waitFor("phone-tab-dock");
  return app;
}

test("3rd root dock tab opens native iOS New-Tab sheet, places >=44pt close x on left of tab pills, and supports switch/close", async () => {
  const app = await openDarkPhone();
  expect(app.count("phone-tab-tabs")).toBe(1);
  expect(app.count("phone-tab-make")).toBe(0);

  const tabsBtn = app.layout("phone-tab-tabs")!;
  expect(tabsBtn.height).toBeGreaterThanOrEqual(44);

  await app.press("phone-tab-tabs");
  await app.waitFor("phone-tab-view-tabs");
  await app.waitFor("phone-tabs");
  await app.waitFor("phone-tabs-add");

  const addBox = app.layout("phone-tabs-add")!;
  expect(addBox.width).toBeGreaterThanOrEqual(44);
  expect(addBox.height).toBeGreaterThanOrEqual(44);

  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/01-phone-tabs-workspace-dark.png").catch(() => undefined);

  await app.press("phone-tabs-add");
  await app.waitFor("phone-tabs-new-sheet");
  await app.waitFor("phone-tabs-new-option-outputs");
  expect(app.count("new-tab-page")).toBe(0);
  expect(app.count("phone-tab-dock")).toBe(1);

  const optionOutputsBox = app.layout("phone-tabs-new-option-outputs")!;
  expect(optionOutputsBox.height).toBeGreaterThanOrEqual(44);

  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/02-phone-tabs-new-tab-dark.png").catch(() => undefined);

  await app.press("phone-tabs-new-option-outputs");
  await app.waitUntil(() => app.count("phone-tabs-new-sheet") === 0);
  await app.waitFor("phone-tabs-item-outputs");

  const outputsTabBox = app.layout("phone-tabs-item-outputs")!;
  const outputsCloseBox = app.layout("phone-tabs-close-outputs")!;
  expect(outputsTabBox.height).toBeGreaterThanOrEqual(44);
  expect(outputsCloseBox.width).toBeGreaterThanOrEqual(44);
  expect(outputsCloseBox.height).toBeGreaterThanOrEqual(44);
  expect(outputsCloseBox.x).toBeLessThan(outputsTabBox.x);

  await app.press("phone-tabs-add");
  await app.waitFor("phone-tabs-new-option-memory");
  await app.press("phone-tabs-new-option-memory");
  await app.waitFor("phone-tabs-item-memory");

  const memoryTabBox = app.layout("phone-tabs-item-memory")!;
  const memoryCloseBox = app.layout("phone-tabs-close-memory")!;
  expect(memoryCloseBox.x).toBeLessThan(memoryTabBox.x);

  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/03-phone-tabs-multi-dark.png").catch(() => undefined);

  await app.press("phone-tabs-item-outputs");
  await app.wait(150);

  await app.press("phone-tabs-close-memory");
  await app.waitUntil(() => app.count("phone-tabs-item-memory") === 0);
  expect(app.count("phone-tabs-item-outputs")).toBe(1);
});
