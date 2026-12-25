import { expect, test } from "nsh/test";
import { open } from "./test/open-app";
import { computePhoneStage } from "./src/lib/mobile-bezel";
import { detectMobileOs, isMobileDevice, toMobileDeviceTarget } from "./src/lib/mobile-device";
import { computeComputerStage } from "./src/lib/takeover-motion";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

const DESKTOP_MAC = {
  id: "m-mac",
  name: "Mac Studio",
  kind: "local",
  online: true,
  capabilities: {
    osPlatform: "darwin",
    desktop: { ready: true, screenLocked: false },
  },
};

const IOS_SIMULATOR = {
  id: "m-ios-sim",
  name: "iPhone 16 Pro",
  kind: "simulator",
  online: true,
  capabilities: {
    osPlatform: "ios",
    osDistribution: "iOS 18.4",
  },
};

const ANDROID_PHONE = {
  id: "m-android-pixel",
  name: "Pixel 9 Pro",
  kind: "mobile",
  online: true,
  capabilities: {
    osPlatform: "android",
    osDistribution: "Android 15",
  },
};

const SAMPLE_FRAME_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const IOS_WITH_FRAME = {
  id: "m-ios-live",
  name: "iPhone 16 Pro Max",
  kind: "mobile",
  online: true,
  capabilities: {
    osPlatform: "ios",
    osDistribution: "iOS 18.4",
    mobileFrameUri: SAMPLE_FRAME_URI,
  },
};

async function openWithMobileDevices(machines: Record<string, unknown>[] = [DESKTOP_MAC, IOS_SIMULATOR, ANDROID_PHONE]) {
  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1", [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines,
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machines/self": { status: 200, body: { machineId: "m-mac" } },
      "GET *api/computers*": { status: 200, body: { computers: [] } },
    },
  });
  await app.waitFor("project-open-p1");
  return app;
}

test("detects mobile devices and simulators while excluding desktop hosts", () => {
  expect(isMobileDevice(DESKTOP_MAC)).toBe(false);
  expect(isMobileDevice(IOS_SIMULATOR)).toBe(true);
  expect(isMobileDevice(ANDROID_PHONE)).toBe(true);

  expect(detectMobileOs(IOS_SIMULATOR)).toBe("ios");
  expect(detectMobileOs(ANDROID_PHONE)).toBe("android");

  const iosTarget = toMobileDeviceTarget(IOS_SIMULATOR);
  expect(iosTarget.os).toBe("ios");
  expect(iosTarget.isSimulator).toBe(true);
  expect(iosTarget.online).toBe(true);

  const androidTarget = toMobileDeviceTarget(ANDROID_PHONE);
  expect(androidTarget.os).toBe("android");
  expect(androidTarget.isSimulator).toBe(false);
  expect(androidTarget.online).toBe(true);
});

test("computes ultra-thin iPhone 16 Pro and Android 2D bezel geometry with takeover seat below", () => {
  const iosNarrow = computePhoneStage(336, 700, "ios");
  expect(iosNarrow.bezel).toBeLessThanOrEqual(6);
  expect(iosNarrow.frame.w).toBeGreaterThan(200);
  expect(iosNarrow.frame.w).toBeLessThanOrEqual(276);
  expect(iosNarrow.screen.w).toBe(Math.round(iosNarrow.frame.w - iosNarrow.bezel * 2));
  expect(iosNarrow.island.h).toBeLessThanOrEqual(17);
  expect(iosNarrow.seat.y).toBe(iosNarrow.frame.y + iosNarrow.frame.h + 8);
  expect(iosNarrow.takeover.narrow).toBe(true);
  expect(iosNarrow.takeover.corner).toBe(iosNarrow.frame.r + 1.5);
  expect(iosNarrow.hintTop).toBeGreaterThan(iosNarrow.seat.y + iosNarrow.seat.h);

  const androidWide = computePhoneStage(680, 740, "android");
  expect(androidWide.bezel).toBeLessThanOrEqual(5.5);
  expect(androidWide.punchHole.r).toBeLessThanOrEqual(5);
  expect(androidWide.frame.r).toBeLessThan(iosNarrow.frame.r);
  expect(androidWide.frame.w / androidWide.frame.h).toBeGreaterThan(0.45);
  expect(androidWide.frame.w / androidWide.frame.h).toBeLessThan(0.5);
});

test("clicking an iOS simulator row opens a dedicated MobileLiveView tab with Dynamic Island and standby info", async () => {
  const app = await openWithMobileDevices();
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("computers-mobile-section");
  await app.waitFor("mobile-device-row-m-ios-sim");
  expect(app.shows("device-mark-iphone")).toBe(true);
  expect(app.shows("device-mark-android")).toBe(true);

  await app.press("mobile-device-row-m-ios-sim");
  await app.waitFor("mobile-live-view");
  expect(app.shows("mobile-bezel-canvas")).toBe(true);
  expect(app.shows("mobile-takeover-canvas")).toBe(true);
  expect(app.shows("mobile-cutout-dynamic-island")).toBe(true);
  expect(app.shows("mobile-cutout-punch-hole")).toBe(false);
  expect(app.shows("mobile-standby-screen")).toBe(true);
  expect(app.shows("mobile-live-frame")).toBe(false);
  expect(app.shows("right-pill-mobile-live")).toBe(true);

  const visibleText = app.texts().join(" ");
  expect(visibleText).toContain("iPhone 16 Pro");
  expect(visibleText).toContain("iOS");
  expect(visibleText).toContain("要自己操作，点「你」或直接点画面");
});

test("clicking an Android device row renders camera punch-hole bezel and deduplicates reopening", async () => {
  const app = await openWithMobileDevices();
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("mobile-device-row-m-android-pixel");

  await app.press("mobile-device-row-m-android-pixel");
  await app.waitFor("mobile-live-view");
  expect(app.shows("mobile-cutout-punch-hole")).toBe(true);
  expect(app.shows("mobile-cutout-dynamic-island")).toBe(false);

  const visibleText = app.texts().join(" ");
  expect(visibleText).toContain("Pixel 9 Pro");
  expect(visibleText).toContain("Android");

  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("mobile-device-row-m-android-pixel");
  await app.press("mobile-device-row-m-android-pixel");
  await app.waitFor("mobile-live-view");
  expect(app.count("right-pill-mobile-live")).toBe(1);
});

test("shares Cairn/你 takeover flow (click-screen takeover, click-backdrop handback, seat switch) and quiet toolbar actions", async () => {
  const app = await openWithMobileDevices();
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("mobile-device-row-m-ios-sim");
  await app.press("mobile-device-row-m-ios-sim");
  await app.waitFor("mobile-live-switch");

  expect(app.shows("mobile-action-back")).toBe(true);
  expect(app.shows("mobile-action-home")).toBe(true);
  expect(app.shows("mobile-action-screenshot")).toBe(true);
  expect(app.shows("mobile-live-seat-cairn")).toBe(true);
  expect(app.shows("mobile-live-seat-owner")).toBe(true);
  expect(app.shows("mobile-live-takeover-overlay")).toBe(true);
  expect(app.shows("mobile-live-backdrop")).toBe(false);

  await app.press("mobile-live-takeover-overlay");
  await app.waitFor("Cairn 已暂停。点画面外或「Cairn」交还");
  expect(app.shows("mobile-live-backdrop")).toBe(true);
  expect(app.shows("mobile-live-takeover-overlay")).toBe(false);

  await app.press("mobile-live-backdrop", { position: { x: 8, y: 8 } });
  await app.waitFor("要自己操作，点「你」或直接点画面");
  expect(app.shows("mobile-live-backdrop")).toBe(false);
  expect(app.shows("mobile-live-takeover-overlay")).toBe(true);

  await app.press("mobile-live-seat-owner");
  await app.waitFor("Cairn 已暂停。点画面外或「Cairn」交还");
  await app.press("mobile-live-seat-owner");
  expect(app.shows("mobile-live-backdrop")).toBe(true);

  await app.press("mobile-live-seat-cairn");
  await app.waitFor("要自己操作，点「你」或直接点画面");

  await app.press("mobile-action-home");
  await app.waitFor("toast-banner");

  await app.press("mobile-action-back");
  await app.waitFor("toast-banner");

  await app.press("mobile-action-screenshot");
  await app.waitFor("toast-banner");
});

test("renders live frame image inside the phone screen viewport when frameUri is supplied", async () => {
  const app = await openWithMobileDevices([DESKTOP_MAC, IOS_WITH_FRAME]);
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("mobile-device-row-m-ios-live");
  await app.press("mobile-device-row-m-ios-live");
  await app.waitFor("mobile-live-frame");
  expect(app.shows("mobile-standby-screen")).toBe(false);
  expect(app.shows("mobile-cutout-dynamic-island")).toBe(true);
});

test("computes synchronized takeover geometry across narrow and wide sizes and keeps takeover aligned on panel expand/restore", async () => {
  const narrowDesktop = computeComputerStage(336, 700, 1.6);
  const wideDesktop = computeComputerStage(1016, 768, 1.6);
  expect(narrowDesktop.narrow).toBe(true);
  expect(wideDesktop.narrow).toBe(false);
  expect(wideDesktop.screen.w).toBeGreaterThan(narrowDesktop.screen.w);
  expect(wideDesktop.seat.y).toBe(wideDesktop.screen.y + wideDesktop.screen.h + 8);
  expect(narrowDesktop.seat.y).toBe(narrowDesktop.screen.y + narrowDesktop.screen.h + 8);

  const app = await openWithMobileDevices();
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("mobile-device-row-m-ios-sim");
  await app.press("mobile-device-row-m-ios-sim");
  await app.waitFor("mobile-live-takeover-overlay");

  await app.press("mobile-live-takeover-overlay");
  await app.waitFor("Cairn 已暂停。点画面外或「Cairn」交还");
  expect(app.shows("mobile-live-backdrop")).toBe(true);

  await app.press("right-expand-btn");
  await app.waitFor("mobile-bezel-canvas");
  expect(app.shows("mobile-takeover-canvas")).toBe(true);
  expect(app.shows("mobile-live-backdrop")).toBe(true);

  await app.press("right-expand-btn");
  await app.waitFor("mobile-bezel-canvas");
  expect(app.shows("mobile-live-backdrop")).toBe(true);
});
