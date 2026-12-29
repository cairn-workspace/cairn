import { expect, open, test } from "nsh/test";
import {
  isVersionBelowMinimum,
  parseRequiredMinVersion,
  resolveOnboardingUpdateMode,
} from "../../src/lib/app-update";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

async function maybeShoot(app: Awaited<ReturnType<typeof open>>, name: string) {
  try {
    const picture = await app.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
  }
}

test("parseRequiredMinVersion and resolveOnboardingUpdateMode follow Scheme A", () => {
  expect(parseRequiredMinVersion("Normal release notes")).toBeNull();
  expect(parseRequiredMinVersion("minRequiredVersion: 0.2.0")).toBe("0.2.0");
  expect(isVersionBelowMinimum("0.1.9414", "0.2.0")).toBe(true);
  expect(isVersionBelowMinimum("0.2.0", "0.2.0")).toBe(false);
  expect(
    resolveOnboardingUpdateMode({
      onboardingActive: true,
      phase: "ready",
      currentVersion: "0.1.9414",
      nextVersion: "0.1.9450",
      notes: "Normal release notes",
    }),
  ).toBe("hidden");
  expect(
    resolveOnboardingUpdateMode({
      onboardingActive: true,
      phase: "ready",
      currentVersion: "0.1.9414",
      nextVersion: "0.2.0",
      notes: "minRequiredVersion: 0.2.0",
    }),
  ).toBe("mandatory-banner");
  expect(
    resolveOnboardingUpdateMode({
      onboardingActive: false,
      phase: "ready",
      currentVersion: "0.1.9414",
      nextVersion: "0.1.9450",
      notes: "Normal release notes",
    }),
  ).toBe("post-onboarding-ready");
});

test("onboarding silently preloads normal updates, suppresses updatedTo, shows mandatory pill, and toasts on finish", async () => {
  const app = await open("../onboarding-update-entry.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.APP_VERSION]: "0.1.9" },
  });
  await app.waitFor("onboarding-overlay");
  await app.press("harness-note-version");
  await app.waitUntil(() => app.shows("note-checked-none"));
  expect(app.shows("onboarding-mandatory-update")).toBe(false);
  await maybeShoot(app, "01-onboarding-silent-preload");

  await app.press("harness-mandatory");
  await app.waitFor("onboarding-mandatory-update");
  expect(app.texts().join(" ")).toContain("发现关键更新 0.1.9500");
  await maybeShoot(app, "02-onboarding-mandatory-pill");

  await app.press("harness-finish");
  await app.waitFor("toast-update-relaunch");
  expect(app.texts().join(" ")).toContain("已在后台准备好");
  await maybeShoot(app, "03-post-onboarding-ready-toast");
});
