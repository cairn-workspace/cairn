import { expect, test } from "nsh/test";
import { EXPERIMENT_IDS } from "./src/lib/experiment-list";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const RELAY = "wss://relay.cairn.example/v1";
const STABLE = { development: false };
const DEVELOPMENT = { development: true };

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", locale: "zh" },
  projects: [{ id: "p1", name: "网店", icon: "globe", color: null }],
  todos: [],
  chiefThreads: [{ id: "c1", title: "Coordinator" }],
  coordinatorChief: { threadId: "c1", chief: {} },
  machines: [
    { id: "m-ios", name: "iPhone 16 Simulator", kind: "simulator", online: true, capabilities: { osPlatform: "ios" } },
  ],
};

const start = async (build: { development: boolean }, choices?: Record<string, boolean>) => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      ...(choices ? { [STORAGE_KEYS.EXPERIMENTS]: JSON.stringify(choices) } : {}),
    },
    modules: {
      nsh: { appInfo: { id: "dev.cairn.nsh", name: "Cairn", version: "0.1.9227", build: 9227, ...build } },
      "cairn/native": { "Microphone.present": true, "Microphone.allowed": true },
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [], activeRun: null } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/computers*": { status: 200, body: { computers: [] } },
      "GET *api/remote/routes": { status: 200, body: { routes: [] } },
      "GET *api/remote/devices": { status: 200, body: [] },
      "POST *pairing*": { status: 200, body: { code: "PAIR-ME", expiresAt: Date.now() + 600_000, relayUrl: RELAY } },
    },
  });
  await app.waitFor("composer-input");
  return app;
};
type App = Awaited<ReturnType<typeof start>>;

const openExperiments = async (app: App) => {
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-experiments");
  await app.waitFor("experiments-section");
};
const flip = (app: App, id: string, checked: boolean) => app.nativeEvent(`experiment-${id}`, "change", { checked });

const openPairing = async (app: App) => {
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-advanced");
  await app.press("settings-nav-remote");
  await app.press("pairing-new");
  await app.chooseMenuItem("配对新设备");
  await app.waitFor("PAIR-ME");
};

test("on Stable the unfinished features stay out of sight until they are switched on, and the choice is kept", async () => {
  const app = await start(STABLE);
  expect(app.shows("composer-talk-btn")).toBe(false);
  await openExperiments(app);
  expect(app.shows("这些功能还没做完，可能会变，也可能被拿掉。Stable 默认关闭，Canary 默认打开。")).toBe(true);
  for (const id of EXPERIMENT_IDS) expect(app.shows(`experiment-${id}`)).toBe(true);
  await flip(app, "voiceTalk", true);
  await app.waitFor("composer-talk-btn");
  expect(JSON.parse(app.storage()[STORAGE_KEYS.EXPERIMENTS] ?? "{}")).toEqual({ voiceTalk: true });

  const again = await start(STABLE, { voiceTalk: true });
  await again.waitFor("composer-talk-btn");
});

test("a development build starts with them on, and one switched off stays off", async () => {
  const app = await start(DEVELOPMENT);
  await app.waitFor("composer-talk-btn");
  await openExperiments(app);
  await flip(app, "voiceTalk", false);
  await app.waitUntil(() => !app.shows("composer-talk-btn"));
});

test("a phone in the device list opens its live screen only while that is on, and switching off closes it", async () => {
  const app = await start(STABLE);
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("mobile-device-row-m-ios");
  await app.press("mobile-device-row-m-ios").catch(() => undefined);
  expect(app.shows("mobile-live-view")).toBe(false);
  await openExperiments(app);
  await flip(app, "mobileLive", true);
  await app.press("mobile-device-row-m-ios");
  await app.waitFor("mobile-live-view");
  await flip(app, "mobileLive", false);
  await app.waitUntil(() => !app.shows("mobile-live-view"));
});

test("a pairing code names the official relay only while that is on", async () => {
  const off = await start(STABLE);
  await openPairing(off);
  expect(off.shows("pairing-relay-url")).toBe(false);

  const on = await start(STABLE, { relay: true });
  await openPairing(on);
  await on.waitFor("pairing-relay-url");
  expect(on.shows(`text:${RELAY}`)).toBe(true);
});
