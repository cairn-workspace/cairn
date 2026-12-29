import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, path: string) {
  try {
    await target.screenshot(path);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) throw err;
  }
}


const now = Date.now();
const MACHINES = [
  {
    id: "m-online",
    name: "Mac Studio",
    hostname: "studio.local",
    kind: "local",
    online: true,
    lastSeenAt: now,
    capabilities: { os: "darwin", cpuCount: 16, arch: "arm64" },
  },
  {
    id: "m-closed",
    name: "Work MacBook",
    hostname: "work-mbp.local",
    kind: "local",
    online: false,
    offlineReason: "closed",
    lastSeenAt: now - 3 * 60 * 1000,
    capabilities: { os: "darwin", cpuCount: 12, arch: "arm64" },
  },
  {
    id: "m-asleep",
    name: "Home Mini",
    hostname: "home-mini.local",
    kind: "local",
    online: false,
    offlineReason: "asleep",
    lastSeenAt: now - 8 * 60 * 1000,
    capabilities: { os: "darwin", cpuCount: 10, arch: "arm64" },
  },
  {
    id: "m-lost",
    name: "Lab Linux Box",
    hostname: "lab-box.local",
    kind: "local",
    online: false,
    offlineReason: "connection_lost",
    lastSeenAt: now - 2 * 60 * 1000,
    capabilities: { os: "linux", cpuCount: 8, arch: "x64" },
  },
];

const COORD_MESSAGES = [
  {
    id: "m1",
    role: "assistant",
    createdAt: now - 2 * 60 * 1000,
    content: JSON.stringify({
      kind: "runner_offline",
      machineId: "m-lost",
      machineName: "Lab Linux Box",
      lastSeenAt: now - 2 * 60 * 1000,
      offlineReason: "connection_lost",
      todos: [{ id: "t1", seqNum: 4, title: "Run integration tests", state: "waiting" }],
      backAt: null,
      recoveredAt: null,
    }),
  },
];

const start = () =>
  open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.APPEARANCE]: "light",
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "en" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "Projects", baseBranch: "main" }],
          todos: [],
          machines: MACHINES,
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: COORD_MESSAGES } },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
    },
  });

test("desktop displays closed, asleep, and connection_lost reasons with check hint across conversation and settings", async () => {
  const app = await start();
  await app.waitFor("chief-runner-offline");
  await app.waitFor("chief-runner-offline-hint");

  await maybeShoot(app, `${SHOT_DIR}/01-desktop-runner-offline-notice.png`);

  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("machine-status-m-closed");
  await app.waitFor("machine-status-m-asleep");
  await app.waitFor("machine-status-m-lost");
  await app.waitFor("machine-offline-hint-m-lost");

  expect(app.shows("machine-offline-hint-m-closed")).toBe(false);
  expect(app.shows("machine-offline-hint-m-asleep")).toBe(false);

  await maybeShoot(app.window("settings"), `${SHOT_DIR}/02-desktop-machines-settings.png`);
});
