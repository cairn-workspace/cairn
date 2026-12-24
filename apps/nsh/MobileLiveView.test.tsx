import { expect, test } from "nsh/test";
import { open } from "./test/open-app";
import { computePhoneStage } from "./src/lib/mobile-bezel";
import { detectMobileOs, isMobileDevice, toMobileDeviceTarget } from "./src/lib/mobile-device";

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
    storage: { "cairn.onboarded.v1": "1", "cairn.nsh.onboarding.done": "1" },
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

test("computes proportional 2D phone bezel geometry for narrow and wide panels", () => {
  const narrow = computePhoneStage(320, 620);
  expect(narrow.frame.w).toBeGreaterThan(160);
  expect(narrow.frame.w).toBeLessThanOrEqual(300);
  expect(narrow.screen.w).toBeLessThan(narrow.frame.w);
  expect(narrow.screen.h).toBeLessThan(narrow.frame.h);
  expect(narrow.screen.x).toBeGreaterThan(narrow.frame.x);
  expect(narrow.screen.y).toBeGreaterThan(narrow.frame.y);
  expect(narrow.island.w).toBeGreaterThan(36);
  expect(narrow.punchHole.r).toBeGreaterThan(3);

  const wide = computePhoneStage(680, 740);
  expect(wide.frame.h).toBeGreaterThan(narrow.frame.h);
  expect(wide.frame.w / wide.frame.h).toBeGreaterThan(0.45);
  expect(wide.frame.w / wide.frame.h).toBeLessThan(0.52);
});

test("clicking an iOS simulator row opens a dedicated MobileLiveView tab with Dynamic Island and standby info", async () => {
  const app = await openWithMobileDevices();
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("computers-mobile-section");
  await app.waitFor("mobile-device-row-m-ios-sim");

  await app.press("mobile-device-row-m-ios-sim");
  await app.waitFor("mobile-live-view");
  expect(app.shows("mobile-bezel-canvas")).toBe(true);
  expect(app.shows("mobile-cutout-dynamic-island")).toBe(true);
  expect(app.shows("mobile-cutout-punch-hole")).toBe(false);
  expect(app.shows("mobile-standby-screen")).toBe(true);
  expect(app.shows("mobile-live-frame")).toBe(false);
  expect(app.shows("right-pill-mobile-live")).toBe(true);

  const visibleText = app.texts().join(" ");
  expect(visibleText).toContain("iPhone 16 Pro");
  expect(visibleText).toContain("iOS");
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

test("toolbar actions show toast feedback and Human/Agent toggle enforces single-holder control", async () => {
  const app = await openWithMobileDevices();
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("mobile-device-row-m-ios-sim");
  await app.press("mobile-device-row-m-ios-sim");
  await app.waitFor("mobile-control-toggle");

  expect(app.shows("mobile-action-back")).toBe(true);
  expect(app.shows("mobile-action-home")).toBe(true);
  expect(app.shows("mobile-action-screenshot")).toBe(true);
  expect(app.shows("mobile-control-agent")).toBe(true);
  expect(app.shows("mobile-control-human")).toBe(true);
  expect(app.texts().join(" ")).toContain("Agent 操控");
  expect(app.texts().join(" ")).toContain("人工操控");

  await app.press("mobile-control-human");
  await app.waitFor("mobile-control-badge-human");
  expect(app.texts().join(" ")).toContain("当前由人工操控 · Agent 输入已锁定");

  await app.press("mobile-control-human");
  expect(app.shows("mobile-control-badge-human")).toBe(true);

  await app.press("mobile-control-agent");
  await app.waitFor("mobile-control-badge-agent");
  expect(app.texts().join(" ")).toContain("当前由 Agent 操控");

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
