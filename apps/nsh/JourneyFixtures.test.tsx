import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { openAsFreshUser, openAsSignedInUser, openAsUpgradeFrom } from "./test/journey-fixtures";

test("openAsFreshUser starts without persisted host or onboarding state", async () => {
  const app = await openAsFreshUser();
  expect(app.storage()[STORAGE_KEYS.HOST]).toBeUndefined();
  expect(app.storage()[STORAGE_KEYS.ONBOARDING_DONE]).toBeUndefined();
});

test("openAsSignedInUser boots directly into the workspace with seeded host and onboarding", async () => {
  const app = await openAsSignedInUser();
  await app.waitFor("sidebar");
  expect(app.shows("project-open-p1")).toBe(true);
  expect(app.storage()[STORAGE_KEYS.ONBOARDING_DONE]).toBe("1");
  expect(app.storage()[STORAGE_KEYS.HOST]).toContain("cairn.test");
});

test("openAsUpgradeFrom seeds previous app version and surfaces updated notice", async () => {
  const app = await openAsUpgradeFrom("0.0.9", {
    entry: "./test/updated-notice-entry.tsx",
    updatedMeta: {
      version: "0.2.0",
      notes: "- Added reusable JourneyFixtures",
    },
  });
  await app.waitFor("updated-notice");
  expect(app.shows("已更新到 0.2.0")).toBe(true);
  await app.press("updated-notice-open");
  await app.waitFor("changelog-sheet");
  expect(app.texts().join(" ")).toContain("Added reusable JourneyFixtures");
  expect(app.storage()[STORAGE_KEYS.APP_VERSION]).toBe("0.2.0");
});
