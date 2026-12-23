import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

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

async function openComputersPanel(width = 1280, height = 820) {
  let acquired = 0;
  let released = 0;
  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width,
    height,
    storage: { "cairn.onboarded.v1": "1" },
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
      "GET *api/teams/team-demo/machines/self": { status: 200, body: { machineId: "m-self" } },
      "GET *api/computers*": {
        status: 200,
        body: {
          computers: [
            {
              id: "b-app",
              kind: "browser",
              state: "running",
              machine: { id: "m-gui", name: "Studio Mac", online: true },
              activity: { title: "Stripe Dashboard", url: "https://dashboard.stripe.com" },
            },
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
          ],
        },
      },
      "POST *api/teams/team-demo/computers/*/screen": (req) => ({
        status: 200,
        body: {
          path: "/ws/screen/mock",
          wsProtocols: [],
          mode: JSON.parse(String(req.body ?? "{}")).mode ?? "view",
        },
      }),
      "POST *api/teams/team-demo/computers/*/control": () => {
        acquired += 1;
        return { status: 200, body: { leaseId: `lease-${acquired}` } };
      },
      "DELETE *api/teams/team-demo/computers/*/control": () => {
        released += 1;
        return { status: 200, body: { ok: true } };
      },
    },
  });
  await app.waitFor("project-open-p1");
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("computers-app-browsers");
  return { app, stats: () => ({ acquired, released }) };
}

test("ComputersTab separates app browsers, hides headless desktops, and folds offline machines", async () => {
  const { app } = await openComputersPanel();
  await app.waitFor("screen-b-app");
  expect(app.shows("computers-app-browsers")).toBe(true);
  expect(app.shows("computers-machines-section")).toBe(true);
  expect(app.shows("screen-d-gui")).toBe(true);
  expect(app.shows("screen-d-self")).toBe(false);
  expect(app.shows("screen-d-linux")).toBe(false);
  expect(app.shows("computers-offline-toggle")).toBe(true);
  expect(app.shows("computer-machine-m-old")).toBe(false);
  await app.press("computers-offline-toggle");
  await app.waitFor("computer-machine-m-old");
});

test("ComputerLiveTab transitions observe -> click-in takeover -> narrow/wide -> click-out release", async () => {
  const { app, stats } = await openComputersPanel(1280, 820);
  await app.waitFor("screen-b-app");
  await app.press("screen-b-app");
  await app.waitFor("computer-live-observe-pill");
  expect(app.texts().join(" ")).toContain("Cairn 正在控制");
  expect(app.texts().join(" ")).toContain("接管");

  await app.press("computer-live-takeover-overlay");
  await app.waitFor("computer-live-narrow-bar");
  expect(stats().acquired).toBe(1);
  expect(app.texts().join(" ")).toContain("你正在控制");
  expect(app.texts().join(" ")).toContain("交还控制权");

  await app.press("right-expand-btn");
  await app.waitFor("computer-live-wide-chin");

  await app.press("computer-live-backdrop");
  await app.waitFor("computer-live-observe-pill");
  expect(stats().released).toBe(1);
});
