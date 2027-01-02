import { expect, test } from "nsh/test";
import { browserToShow } from "../../src/lib/machine-surfaces";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const SELF_MACHINE = {
  id: "m-self",
  name: "Mac mini",
  kind: "local",
  online: true,
  capabilities: {
    osPlatform: "darwin",
    desktop: { ready: true, screenLocked: false },
  },
};

const REMOTE_GUI = {
  id: "m-gui",
  name: "Studio Mac",
  kind: "remote",
  online: true,
  capabilities: {
    osPlatform: "darwin",
    desktop: { ready: true, screenLocked: false },
  },
};

const HEADLESS = {
  id: "m-linux",
  name: "Build Box",
  kind: "remote",
  online: true,
  capabilities: {
    osPlatform: "linux",
    desktop: { ready: false, reason: "no-display" },
  },
};

const OFFLINE = {
  id: "m-old",
  name: "Laptop",
  kind: "remote",
  online: false,
  capabilities: { osPlatform: "darwin" },
};

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) {
      throw err;
    }
  }
}

async function openPanel(opts: {
  width?: number;
  height?: number;
  withBrowser?: boolean;
  screen?: (req?: { body?: unknown }) => { status: number; body: unknown } | null;
  ensureBrowser?: () => { status: number; body: unknown };
} = {}) {
  let ensureCalls = 0;
  let acquired = 0;
  let released = 0;
  const browserActions: Array<Record<string, unknown>> = [];
  const computers: Record<string, unknown>[] = [
    {
      id: "d-self",
      kind: "desktop",
      state: "running",
      machine: { id: "m-self", name: "Mac mini", online: true },
    },
    {
      id: "d-gui",
      kind: "desktop",
      state: "running",
      machine: { id: "m-gui", name: "Studio Mac", online: true },
    },
    {
      id: "d-linux",
      kind: "desktop",
      state: "running",
      machine: { id: "m-linux", name: "Build Box", online: true },
    },
  ];
  if (opts.withBrowser !== false) {
    computers.unshift({
      id: "b-app",
      kind: "browser",
      state: "running",
      machine: { id: "m-gui", name: "Studio Mac", online: true },
      activity: { title: "Stripe Dashboard", url: "https://dashboard.stripe.com" },
    });
  }
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: opts.width ?? 1280,
    height: opts.height ?? 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "t", name: "test", runsTasksHere: true }),
    },
    modules: {
      "cairn/native": {
        "LocalHost.available": true,
        "LocalHost.start": async () => ({ url: "http://127.0.0.1:4199", token: "bridge-tok" }),
        "LocalHost.stop": async () => {},
      },
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [SELF_MACHINE, REMOTE_GUI, HEADLESS, OFFLINE],
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "POST http://127.0.0.1:4199/host/remote-runner": {
        status: 200,
        body: { origin: "https://cairn.test", serverRunning: false, lastBootError: null },
      },
      "GET http://127.0.0.1:4199/host/tray": {
        status: 200,
        body: {
          runner: "on",
          keepAwake: "system",
          lidClosedAvailable: true,
          activeHostId: "local",
          activeOrigin: "https://cairn.test",
          machineId: "m-self",
        },
      },
      "GET http://127.0.0.1:4199/host/events": { status: 200, body: "" },
      "GET *api/computers*": { status: 200, body: { computers } },
      "POST *api/teams/team-demo/machines/*/browser/ensure": () => {
        ensureCalls += 1;
        if (opts.ensureBrowser) return opts.ensureBrowser();
        return {
          status: 201,
          body: {
            created: true,
            computer: {
              id: "b-auto",
              kind: "browser",
              scopeKey: "browser:machine-m-self",
              state: "running",
              machine: { id: "m-self", name: "Mac mini", online: true },
              activity: null,
            },
          },
        };
      },
      "POST *api/teams/team-demo/computers/*/screen": (req) =>
        opts.screen?.(req) ?? { status: 200, body: { path: "/ws/screen/mock", wsProtocols: [] } },
      "POST *api/teams/team-demo/computers/*/control": () => {
        acquired += 1;
        return { status: 200, body: { leaseId: `lease-${acquired}` } };
      },
      "DELETE *api/teams/team-demo/computers/*/control": () => {
        released += 1;
        return { status: 200, body: { ok: true } };
      },
      "POST *api/teams/team-demo/computers/*/browser-action": (req) => {
        browserActions.push(JSON.parse(String(req.body ?? "{}")) as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
    },
  });
  await app.waitFor("project-open-p1");
  return { app, stats: () => ({ acquired, released }), ensureCalls: () => ensureCalls, browserActions: () => browserActions };
}

test("ComputersTab shows one clean row per machine with self and headless desktop gated", async () => {
  const { app } = await openPanel();
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("computers-machines-section");
  await app.waitFor("screen-d-gui");
  expect(app.shows("computers-app-browsers")).toBe(false);
  expect(app.shows("screen-d-self")).toBe(false);
  expect(app.shows("screen-d-linux")).toBe(false);
  expect(app.shows("machine-browser-m-self")).toBe(true);
  expect(app.shows("machine-browser-m-gui")).toBe(true);
  expect(app.shows("machine-browser-m-linux")).toBe(true);
  expect(app.shows("machine-terminal-m-self")).toBe(true);
  expect(app.shows("machine-terminal-m-gui")).toBe(true);
  expect(app.shows("machine-terminal-m-linux")).toBe(true);
  await maybeShoot(app, "devices-browser-surfaces");
  expect(app.shows("computers-offline-toggle")).toBe(true);
  expect(app.shows("computer-machine-m-old")).toBe(false);
  await app.press("computers-offline-toggle");
  await app.waitFor("computer-machine-m-old");
});

test("browser is a first-class right tab that auto-launches with retry and reuses live view", async () => {
  let attempt = 0;
  const auto = await openPanel({
    withBrowser: false,
    ensureBrowser: () => {
      attempt += 1;
      if (attempt === 1) return { status: 502, body: { error: "chrome launch failed" } };
      return {
        status: 201,
        body: {
          created: true,
          computer: {
            id: "b-auto",
            kind: "browser",
            scopeKey: "browser:machine-m-self",
            state: "running",
            machine: { id: "m-self", name: "Mac mini", online: true },
            activity: null,
          },
        },
      };
    },
  });
  await auto.app.keyboard.press("mod+t");
  await auto.app.waitFor("new-tab-option-browser");
  await auto.app.press("new-tab-option-browser");
  await auto.app.waitFor("browser-tab-error");
  await maybeShoot(auto.app, "browser-tab-error");
  await auto.app.press("browser-tab-retry");
  await auto.app.waitFor("computer-live-switch");
  await maybeShoot(auto.app, "browser-tab-live");
  expect(auto.ensureCalls()).toBe(2);

  const live = await openPanel({ withBrowser: true });
  await live.app.keyboard.press("alt+shift+mod+b");
  await live.app.waitFor("computer-live-switch");
  expect(live.ensureCalls()).toBe(0);
  expect(live.app.shows("computer-live-takeover-overlay")).toBe(true);
  expect(live.app.shows("computer-live-say")).toBe(false);
});

test("ComputerLiveTab transitions observe -> click-in takeover -> narrow/wide -> click-out release", async () => {
  const { app, stats } = await openPanel();
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("screen-d-gui");
  await app.press("screen-d-gui");
  await app.waitFor("computer-live-frame-narrow");

  await app.press("computer-live-takeover-overlay");
  await app.waitFor("computer-live-backdrop");
  expect(app.shows("computer-live-say")).toBe(false);
  await app.waitUntil(() => stats().acquired === 1);

  await app.press("right-expand-btn");
  await app.waitFor("computer-live-frame-wide");

  await app.press("computer-live-backdrop", { position: { x: 8, y: 8 } });
  await app.waitFor("computer-live-takeover-overlay");
  expect(app.shows("computer-live-say")).toBe(false);
  await app.waitUntil(() => stats().released === 1);
});

test("the single machine capsule under the screen hands it over via overlay/backdrop/escape and removes Cairn|你 seats", async () => {
  const { app, stats } = await openPanel();
  await app.keyboard.press("alt+shift+mod+b");
  await app.waitFor("computer-live-switch");
  expect(app.shows("computer-live-seat-cairn")).toBe(false);
  expect(app.shows("computer-live-seat-owner")).toBe(false);
  await app.press("computer-live-takeover-overlay");
  await app.waitFor("computer-live-backdrop");
  expect(app.shows("computer-live-say")).toBe(false);
  await app.waitUntil(() => stats().acquired === 1);
  await app.keyboard.press("escape");
  await app.waitFor("computer-live-takeover-overlay");
  expect(app.shows("computer-live-say")).toBe(false);
  await app.waitUntil(() => stats().released === 1);
  expect(stats()).toEqual({ acquired: 1, released: 1 });
});

test("the browser tab shows the page of the task on screen, else the one opened last", () => {
  const at = (id: string, scopeKey: string, state = "running") => ({ id, scopeKey, kind: "browser", state }) as never;
  const list = [at("a", "browser:worker-1"), at("b", "browser:worker-2"), at("c", "browser:worker-3", "stopped")];
  expect(browserToShow(list, "1")?.id).toBe("a");
  expect(browserToShow(list, "3")?.id).toBe("b");
  expect(browserToShow(list)?.id).toBe("b");
  expect(browserToShow([], "1")).toBe(null);
});

test("a screen that cannot open says why and opens on retry", async () => {
  let refuse = true;
  const { app } = await openPanel({
    screen: () => (refuse ? { status: 409, body: { error: "the browser host is not connected" } } : null),
  });
  await app.keyboard.press("alt+shift+mod+b");
  await app.waitFor("打不开画面");
  refuse = false;
  await app.press("重试");
  await app.waitFor("computer-live-switch");
});

test("leaving the screen while controlling hands control back", async () => {
  const { app, stats } = await openPanel();
  await app.keyboard.press("alt+shift+mod+b");
  await app.waitFor("computer-live-switch");
  await app.press("computer-live-takeover-overlay");
  await app.waitFor("computer-live-backdrop");
  expect(app.shows("computer-live-say")).toBe(false);
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("computers-machines-section");
  expect(stats().released).toBe(1);
});

test("a terminal that cannot connect says so in the middle with a way to try again", async () => {
  const { app } = await openPanel();
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("machine-terminal-m-linux");
  await app.press("machine-terminal-m-linux");
  await app.waitFor("terminal-failed");
  expect(app.texts().join(" ")).toContain("连不上 Build Box");
  expect(app.shows("重新连接")).toBe(true);
  expect(app.shows("terminal-ended")).toBe(false);
});

test("browser toolbar shows blank-page hint on fresh browser, validates URLs, and dispatches browser actions", async () => {
  const auto = await openPanel({
    withBrowser: false,
    ensureBrowser: () => ({
      status: 201,
      body: {
        created: true,
        computer: {
          id: "b-blank",
          kind: "browser",
          scopeKey: "browser:machine-m-self",
          state: "running",
          machine: { id: "m-self", name: "Mac mini", online: true },
          activity: null,
        },
      },
    }),
  });
  await auto.app.keyboard.press("alt+shift+mod+b");
  await auto.app.waitFor("browser-toolbar");
  await auto.app.waitFor("browser-blank-overlay");

  const beforeError = captureLayoutSnapshot(auto.app, {
    siblingTestIds: ["browser-toolbar"],
    actionButtonTestIds: ["browser-nav-back", "browser-tab-new"],
  });
  await auto.app.clear("browser-url-input");
  await auto.app.type("browser-url-input", "javascript:alert(1)");
  await auto.app.keyboard.press("enter");
  await auto.app.waitFor("browser-nav-error");
  assertZeroLayoutShift(
    beforeError,
    captureLayoutSnapshot(auto.app, {
      siblingTestIds: ["browser-toolbar"],
      actionButtonTestIds: ["browser-nav-back", "browser-tab-new"],
    }),
  );
  expect(auto.browserActions()).toEqual([]);

  await auto.app.clear("browser-url-input");
  await auto.app.type("browser-url-input", "123");
  await auto.app.keyboard.press("enter");
  await auto.app.waitUntil(() => auto.browserActions().length === 1);
  expect(auto.browserActions()[0]).toEqual({
    action: "open",
    url: "https://www.google.com/search?q=123",
  });
  await auto.app.waitUntil(() => !auto.app.shows("browser-blank-overlay"));

  await auto.app.clear("browser-url-input");
  await auto.app.type("browser-url-input", "not a valid url");
  await auto.app.keyboard.press("enter");
  await auto.app.waitUntil(() => auto.browserActions().length === 2);
  expect(auto.browserActions()[1]).toEqual({
    action: "open",
    url: "https://www.google.com/search?q=not+a+valid+url",
  });

  await auto.app.clear("browser-url-input");
  await auto.app.type("browser-url-input", "1.2.3.4");
  await auto.app.keyboard.press("enter");
  await auto.app.waitUntil(() => auto.browserActions().length === 3);
  expect(auto.browserActions()[2]).toEqual({ action: "open", url: "http://1.2.3.4/" });

  await auto.app.clear("browser-url-input");
  await auto.app.type("browser-url-input", "example.com");
  await auto.app.keyboard.press("enter");
  await auto.app.waitUntil(() => auto.browserActions().length === 4);
  expect(auto.browserActions()[3]).toEqual({ action: "open", url: "https://example.com/" });

  await auto.app.press("browser-nav-back");
  await auto.app.waitUntil(() => auto.browserActions().length === 5);
  await auto.app.press("browser-nav-forward");
  await auto.app.waitUntil(() => auto.browserActions().length === 6);
  await auto.app.press("browser-nav-reload");
  await auto.app.waitUntil(() => auto.browserActions().length === 7);
  expect(auto.browserActions().slice(4)).toEqual([
    { action: "back" },
    { action: "forward" },
    { action: "reload" },
  ]);

  await auto.app.waitFor("browser-toolbar");
  await auto.app.hover("browser-tab-new");
  await auto.app.wait(450);
  await auto.app.press("browser-tab-new");
  await auto.app.waitUntil(() => auto.browserActions().length === 8);
  expect(auto.browserActions()[7]).toEqual({ action: "tab_new" });
  await auto.app.waitFor("browser-tab-t2");
  await auto.app.waitFor("browser-blank-overlay");

  // Both tabs show their site icon and overlap the hover-only close button in the exact same left slot.
  const tab1Icon = auto.app.layout("browser-tab-icon-t1");
  const tab1Button = auto.app.layout("browser-tab-t1");
  const tab1Close = auto.app.layout("browser-tab-close-t1");
  const tab2Icon = auto.app.layout("browser-tab-icon-t2");
  const tab2Close = auto.app.layout("browser-tab-close-t2");
  const urlInput = auto.app.layout("browser-url-input");
  expect(tab1Icon).not.toBeNull();
  expect(tab1Close).not.toBeNull();
  expect(tab1Button).not.toBeNull();
  expect(tab2Icon).not.toBeNull();
  expect(tab2Close).not.toBeNull();
  expect(urlInput).not.toBeNull();
  expect(tab1Close!.x).toBeLessThan(tab1Button!.x);
  expect(Math.abs((tab1Close!.x + tab1Close!.width / 2) - (tab1Icon!.x + tab1Icon!.width / 2))).toBeLessThanOrEqual(1);
  expect(tab2Close!.x).toBeLessThan(urlInput!.x);
  expect(Math.abs((tab2Close!.x + tab2Close!.width / 2) - (tab2Icon!.x + tab2Icon!.width / 2))).toBeLessThanOrEqual(1);

  await auto.app.press("browser-tab-t1");
  await auto.app.waitUntil(() => auto.browserActions().length === 9);
  expect(auto.browserActions()[8]).toEqual({ action: "tab_select", target: "t1" });

  await auto.app.hover("browser-tab-wrap-t2");
  await auto.app.press("browser-tab-close-t2");
  await auto.app.waitUntil(() => auto.browserActions().length === 10);
  expect(auto.browserActions()[9]).toEqual({ action: "tab_close", target: "t2" });
  await auto.app.waitUntil(() => !auto.app.shows("browser-tab-t2"));
  // With only one tab left, the close button is not rendered at all.
  expect(auto.app.shows("browser-tab-close-t1")).toBe(false);

  // Dedicated shortcut Option+Cmd+T opens a new browser tab instead of hijacking global Cmd+T.
  await auto.app.keyboard.press("mod+alt+t");
  await auto.app.waitUntil(() => auto.browserActions().length === 11);
  expect(auto.browserActions()[10]).toEqual({ action: "tab_new" });
  await auto.app.waitFor("browser-tab-t3");
  await auto.app.hover("browser-tab-t3");
  await auto.app.press("browser-tab-close-t3");
  await auto.app.waitUntil(() => auto.browserActions().length === 12);
  await auto.app.waitUntil(() => !auto.app.shows("browser-tab-t3"));
});

test("handing control back does not emit a closed-screen error and stale 409 lease auto-recovers", async () => {
  let screenCalls = 0;
  let injectedStaleError = false;
  const { app, stats } = await openPanel({
    screen: (req) => {
      screenCalls += 1;
      const body = String(req?.body ?? "");
      if (body.includes('"mode":"control"') && screenCalls >= 4 && !injectedStaleError) {
        injectedStaleError = true;
        return { status: 409, body: { error: "a live control lease is required" } };
      }
      return { status: 200, body: { path: `/ws/screen/mock-${screenCalls}`, wsProtocols: [] } };
    },
  });
  await app.keyboard.press("alt+shift+mod+b");
  await app.waitFor("computer-live-switch");
  await app.press("computer-live-takeover-overlay");
  await app.waitFor("computer-live-backdrop");
  expect(app.shows("computer-live-say")).toBe(false);
  await app.waitUntil(() => stats().acquired === 1);

  // Hand back to Cairn and assert no error banner appears.
  await app.press("computer-live-backdrop", { position: { x: 8, y: 8 } });
  await app.waitFor("computer-live-takeover-overlay");
  expect(app.shows("computer-live-say")).toBe(false);
  await app.waitUntil(() => stats().released === 1);
  expect(app.shows("computer-live-control-error")).toBe(false);

  // Re-taking control when the server rejects a stale lease acquires a fresh one cleanly.
  await app.press("computer-live-takeover-overlay");
  await app.waitFor("computer-live-backdrop");
  expect(app.shows("computer-live-say")).toBe(false);
  await app.waitUntil(() => stats().acquired >= 2);
  expect(app.shows("computer-live-control-error")).toBe(false);
});
