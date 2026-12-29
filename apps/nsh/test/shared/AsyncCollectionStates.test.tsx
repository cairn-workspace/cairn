import { expect, open, test } from "nsh/test";
import {
  hasMachineAccountsSnapshot,
  isBootstrapPending,
  resolveCollectionState,
  resolveMachineCollectionState,
  resolveModelsCollectionState,
  resolveSubscriptionAccountsState,
} from "../../src/lib/async-list-state";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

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
  ).toBe("loading");
  expect(
    resolveMachineCollectionState({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: true,
      localRunnerState: "off",
      count: 0,
    }),
  ).toBe("empty");
  expect(
    resolveMachineCollectionState({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: true,
      localRunnerState: "failed",
      count: 0,
    }),
  ).toBe("empty");
  expect(
    resolveMachineCollectionState({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: true,
      localRunnerState: "served",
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

  expect(hasMachineAccountsSnapshot(undefined)).toBe(false);
  expect(hasMachineAccountsSnapshot({})).toBe(false);
  expect(hasMachineAccountsSnapshot({ claude: { canSignIn: true, accounts: [] } })).toBe(true);
  expect(
    resolveSubscriptionAccountsState({
      machineState: "ready",
      activeMachine: { capabilities: {} },
    }),
  ).toBe("loading");
  expect(
    resolveSubscriptionAccountsState({
      machineState: "ready",
      activeMachine: { capabilities: { accounts: {} } },
    }),
  ).toBe("loading");
  expect(
    resolveSubscriptionAccountsState({
      machineState: "ready",
      activeMachine: { capabilities: { accounts: { claude: { canSignIn: true, accounts: [] } } } },
    }),
  ).toBe("ready");
  expect(
    resolveSubscriptionAccountsState({
      machineState: "empty",
      activeMachine: null,
    }),
  ).toBe("empty");

  expect(
    resolveModelsCollectionState({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: true,
      localRunnerState: "starting",
      machines: [],
      sourcesCount: 0,
    }),
  ).toBe("loading");
  expect(
    resolveModelsCollectionState({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: true,
      localRunnerState: "on",
      machines: [{ online: true, capabilities: { accounts: {} } }],
      sourcesCount: 0,
    }),
  ).toBe("loading");
  expect(
    resolveModelsCollectionState({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: false,
      localRunnerState: null,
      machines: [{ online: true }],
      sourcesCount: 0,
    }),
  ).toBe("empty");
  expect(
    resolveModelsCollectionState({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: false,
      localRunnerState: null,
      machines: [{ online: true, capabilities: { accounts: { claude: { accounts: [] } } } }],
      sourcesCount: 0,
    }),
  ).toBe("empty");
  expect(
    resolveModelsCollectionState({
      connectionState: "connected",
      hasBootstrap: true,
      localBridgeActive: true,
      localRunnerState: "starting",
      machines: [],
      sourcesCount: 2,
    }),
  ).toBe("ready");
});

test("onboarding subscription tab separates loading, empty, and ready machine states", async () => {
  const app = await open("../async-collection-entry.tsx", {
    platform: "macos",
    width: 1120,
    height: 760,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.APP_VERSION]: "0.1.9420" },
  });

  await app.waitFor("provider-machines-loading");
  expect(app.shows("provider-machines-loading-hint")).toBe(true);
  expect(app.shows("provider-machines-empty")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("没有在线的设备可以登录账号");
  await maybeShoot(app, "01-machines-loading");

  await app.press("set-empty");
  await app.waitFor("provider-machines-empty");
  expect(app.shows("provider-machines-loading")).toBe(false);
  expect(app.shows("provider-machines-empty-action")).toBe(true);
  expect(app.texts().join(" ")).toContain("没有在线的设备可以登录账号");
  await maybeShoot(app, "02-machines-empty");

  await app.press("set-empty-web");
  await app.waitFor("provider-vendor-web-badge-codex");
  expect(app.shows("provider-machines-empty")).toBe(true);
  expect(app.shows("provider-machines-empty-action")).toBe(true);
  expect(app.texts().join(" ")).toContain("当前没有在线设备，可先使用网页登录");
  await maybeShoot(app, "04-machines-empty-web");

  await app.press("set-probing");
  await app.wait(100);
  expect(app.shows("provider-machines-loading")).toBe(true);
  expect(app.shows("provider-machines-loading-hint")).toBe(true);
  expect(app.shows("provider-machines-empty")).toBe(false);
  expect(app.shows("provider-unavailable-box")).toBe(false);
  await maybeShoot(app, "01b-probing-accounts-loading");

  await app.press("set-ready");
  await app.waitUntil(() => app.shows("ian@cairn.example"));
  expect(app.shows("provider-machines-loading")).toBe(false);
  expect(app.shows("provider-machines-empty")).toBe(false);
  const importBtn = app.layout("provider-import-selected");
  expect(importBtn).not.toBeNull();
  expect(importBtn!.y + importBtn!.height).toBeLessThanOrEqual(680);
  await maybeShoot(app, "03-machines-ready");

  await app.press("onboard-next-btn");
  await app.waitFor("onboarding-tools-step");
  await app.wait(350);
  await maybeShoot(app, "05-step-tools");

  await app.press("onboard-next-btn");
  await app.waitFor("text:允许 Cairn 操作本机");
  await app.wait(350);
  await maybeShoot(app, "06-step-permissions");
});
