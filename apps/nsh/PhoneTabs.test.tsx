import { type App, expect, open, test } from "nsh/test";
import { NETWORK, SIGNED_IN } from "./feature-map/world";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

async function openDarkPhone(): Promise<App> {
  const app = await open("./App.tsx", {
    platform: "ios",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: NETWORK,
  });
  await app.waitFor("phone-tab-dock");
  return app;
}

test("3rd root dock tab opens desktop-parity multi-tab workspace with +, switch, close, and >=44pt HIG targets", async () => {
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
  await app.waitFor("new-tab-page");
  await app.waitFor("new-tab-option-outputs");
  expect(app.count("phone-tab-dock")).toBe(1);
  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/02-phone-tabs-new-tab-dark.png").catch(() => undefined);

  await app.press("new-tab-option-outputs");
  await app.waitFor("phone-tabs-item-outputs");
  const outputsTabBox = app.layout("phone-tabs-item-outputs")!;
  const outputsCloseBox = app.layout("phone-tabs-close-outputs")!;
  expect(outputsTabBox.height).toBeGreaterThanOrEqual(44);
  expect(outputsCloseBox.width).toBeGreaterThanOrEqual(44);
  expect(outputsCloseBox.height).toBeGreaterThanOrEqual(44);

  await app.press("phone-tabs-add");
  await app.waitFor("new-tab-option-memory");
  await app.press("new-tab-option-memory");
  await app.waitFor("phone-tabs-item-memory");

  await app.wait(250);
  await app.screenshot("dist/nsh-screenshots/03-phone-tabs-multi-dark.png").catch(() => undefined);

  await app.press("phone-tabs-item-outputs");
  await app.wait(150);

  await app.press("phone-tabs-close-memory");
  await app.waitUntil(() => app.count("phone-tabs-item-memory") === 0);
  expect(app.count("phone-tabs-item-outputs")).toBe(1);
});
