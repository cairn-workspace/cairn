import { expect, open, test } from "nsh/test";
import {
  isBootstrapPending,
  resolveCollectionState,
  resolveMachineCollectionState,
} from "./src/lib/async-list-state";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

async function maybeShoot(app: Awaited<ReturnType<typeof open>>, name: string) {
  try {
    const picture = await app.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
  }
}

test("resolveCollectionState and resolveMachineCollectionState separate loading, empty, and ready", () => {
  expect(resolveCollectionState({ loaded: false, count: 0 })).toBe("loading");
  expect(resolveCollectionState({ loaded: true, loading: true, count: 0 })).toBe("loading");
  expect(resolveCollectionState({ loaded: true, loading: false, count: 0 })).toBe("empty");
  expect(resolveCollectionState({ loaded: false, count: 2 })).toBe("ready");

  expect(isBootstrapPending("idle", false)).toBe(true);
  expect(isBootstrapPending("loading", false)).toBe(true);
  expect(isBootstrapPending("error", false)).toBe(false);
  expect(isBootstrapPending("connected", true)).toBe(false);

  expect(
    resolveMachineCollectionState({
      connectionState: "loading",
      hasBootstrap: false,
      localBridgeActive: false,
      localRunnerState: null,
      count: 0,
    }),
  ).toBe("loading");
  expect(
    resolveMachineCollectionState({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: true,
      localRunnerState: "starting",
      count: 0,
    }),
  ).toBe("loading");
  expect(
    resolveMachineCollectionState({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: true,
      localRunnerState: "on",
      count: 0,
    }),
  ).toBe("empty");
  expect(
    resolveMachineCollectionState({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: false,
      localRunnerState: null,
      count: 0,
    }),
  ).toBe("empty");
  expect(
    resolveMachineCollectionState({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: true,
      localRunnerState: "on",
      count: 1,
    }),
  ).toBe("ready");
});

test("onboarding subscription tab separates loading, empty, and ready machine states", async () => {
  const app = await open("./test/async-collection-entry.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.APP_VERSION]: "0.1.9420" },
  });

  await app.waitFor("provider-machines-loading");
  expect(app.shows("provider-machines-empty")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("没有在线的设备可以登录账号");
  await maybeShoot(app, "01-machines-loading");

  await app.press("set-empty");
  await app.waitFor("provider-machines-empty");
  expect(app.shows("provider-machines-loading")).toBe(false);
  expect(app.texts().join(" ")).toContain("没有在线的设备可以登录账号");
  await maybeShoot(app, "02-machines-empty");

  await app.press("set-ready");
  await app.waitUntil(() => app.shows("ian@cairn.example"));
  expect(app.shows("provider-machines-loading")).toBe(false);
  expect(app.shows("provider-machines-empty")).toBe(false);
  await maybeShoot(app, "03-machines-ready");
});
