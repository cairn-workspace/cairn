import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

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
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported") && !msg.includes("No such file") && !msg.includes("ENOENT")) {
      throw err;
    }
  }
}

async function openScene(opts: {
  withBrowser?: boolean;
  ensureBrowser?: () => { status: number; body: unknown };
} = {}) {
  let ensureCalls = 0;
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
  if (opts.withBrowser) {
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
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.APPEARANCE]: "light",
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "en" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines: [SELF_MACHINE, REMOTE_GUI, HEADLESS, OFFLINE],
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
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
              scopeKey: "browser:machine-m-gui",
              state: "running",
              machine: { id: "m-gui", name: "Studio Mac", online: true },
              activity: null,
            },
          },
        };
      },
      "POST *api/teams/team-demo/computers/*/screen": {
        status: 200,
        body: { path: "/ws/screen/mock", wsProtocols: [] },
      },
      "POST *api/teams/team-demo/computers/*/control": {
        status: 200,
        body: { leaseId: "lease-1" },
      },
      "DELETE *api/teams/team-demo/computers/*/control": {
        status: 200,
        body: { ok: true },
      },
    },
  });
  await app.waitFor("project-open-p1");
  return { app, ensureCalls: () => ensureCalls };
}

test("Devices tab exposes Browser surface for every online desktop machine", async () => {
  const { app } = await openScene({ withBrowser: false });
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("computers-machines-section");
  await app.waitFor("machine-browser-m-self");
  expect(app.shows("machine-browser-m-self")).toBe(true);
  expect(app.shows("machine-browser-m-gui")).toBe(true);
  expect(app.shows("machine-browser-m-linux")).toBe(true);
  expect(app.shows("screen-d-gui")).toBe(true);
  expect(app.shows("screen-d-linux")).toBe(false);
  expect(app.shows("machine-terminal-m-self")).toBe(true);
  expect(app.shows("machine-terminal-m-gui")).toBe(true);
  expect(app.shows("machine-terminal-m-linux")).toBe(true);
  await maybeShoot(app, "01-devices-browser-surfaces");
});

test("Browser tab auto-launches on view with retry error state and live transition", async () => {
  let attempt = 0;
  const { app, ensureCalls } = await openScene({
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
            scopeKey: "browser:machine-m-gui",
            state: "running",
            machine: { id: "m-gui", name: "Studio Mac", online: true },
            activity: null,
          },
        },
      };
    },
  });
  await app.keyboard.press("alt+shift+mod+b");
  await app.waitFor("browser-tab-error");
  await maybeShoot(app, "02-browser-tab-error");
  await app.press("browser-tab-retry");
  await app.waitFor("computer-live-switch");
  await maybeShoot(app, "03-browser-tab-live");
  expect(ensureCalls()).toBe(2);
});
