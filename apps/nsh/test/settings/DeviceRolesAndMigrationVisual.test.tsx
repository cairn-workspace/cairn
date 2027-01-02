import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open, openChinese } from "../open-app";

const LOCAL_SERVER = "http://127.0.0.1:8787";
const OWNER_TOKEN = "a".repeat(64);
const TAILSCALE_URL = "https://owner-macbook.tail-demo.ts.net";
const LAN_URL = "http://192.168.1.18:8787";

const BOOTSTRAP = {
  teamId: "team-demo",
  githubLogin: "octocat",
  user: { id: "u1", name: "Ian", displayName: "Ian" },
  projects: [{ id: "p1", name: "Cairn", icon: "folder", color: null }],
  chiefThreads: [{ id: "c1", projectId: null, title: "Coordinator" }],
  todos: [],
  machines: [
    { id: "m-local", name: "Owner MacBook", hostname: "owner-macbook.local", kind: "local", online: true },
    { id: "m-mini", name: "Mac mini Studio", hostname: "macmini.tail-demo.ts.net", kind: "remote", online: true },
  ],
};

function baseStorage() {
  return {
    [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
    [STORAGE_KEYS.ONBOARDING_DONE]: "1",
    [STORAGE_KEYS.HOST]: JSON.stringify({
      id: "local-embedded",
      name: "这台电脑",
      url: LOCAL_SERVER,
      token: OWNER_TOKEN,
      source: "manual",
    }),
  };
}

function baseNetwork() {
  return {
    "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
    "GET *api/teams/team-demo/projects*": { status: 200, body: BOOTSTRAP.projects },
    "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *api/teams/team-demo/machine-enrollments": { status: 200, body: { enrollments: [] } },
    "GET *api/teams/team-demo/apps": { status: 200, body: { connectors: [] } },
    "GET *api/remote/tailscale": { status: 200, body: { state: "ready", url: TAILSCALE_URL } },
    "GET *api/remote/routes": {
      status: 200,
      body: {
        environmentId: "env-local-1",
        routes: [
          { kind: "tailnet", url: TAILSCALE_URL },
          { kind: "lan", url: LAN_URL },
        ],
      },
    },
    "GET *api/remote/devices": { status: 200, body: [] },
    "GET *api/remote/lan/hosts": { status: 200, body: { hosts: [] } },
    "GET *api/server/lan-hosts": { status: 200, body: { hosts: [] } },
    "GET *api/remote/tailnet/peers": {
      status: 200,
      body: {
        state: "ready",
        peers: [
          { id: "peer-1", name: "linux-dev-box", os: "linux", readiness: "ready", enrolledMachineId: null },
          { id: "peer-2", name: "macmini.tail-demo.ts.net", os: "macos", readiness: "ready", enrolledMachineId: "m-mini" },
        ],
      },
    },
    "POST *api/remote/pairing": {
      status: 201,
      body: {
        id: "g1",
        code: "PAIR-2027",
        expiresAt: Date.now() + 600_000,
        environmentId: "env-local-1",
        serverUrl: TAILSCALE_URL,
        routes: [
          { kind: "tailnet", url: TAILSCALE_URL },
          { kind: "lan", url: LAN_URL },
        ],
        hostPairingLink: `cairn://pair?url=${encodeURIComponent(TAILSCALE_URL)}&code=PAIR-2027&env=env-local-1`,
      },
    },
    "GET *api/auth/me": { status: 200, body: { user: { id: "u1", name: "Ian" } } },
  };
}

test("AddRunnerSheet and PairingSheet render clear separated roles on native macOS", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  const app = await openChinese("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: baseStorage(),
    network: baseNetwork(),
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");

  await app.press("settings-nav-machines");
  await app.waitFor("machines-add-btn");
  await app.press("machines-add-btn");
  await app.waitFor("add-machine-sheet");
  await app.waitFor("add-runner-discovery");
  await app.waitFor("tailnet-peer-peer-1");
  expect(app.shows("add-machine-tab-desktop")).toBe(true);
  expect(app.shows("add-machine-tab-cli")).toBe(true);
  expect(app.shows("add-machine-tab-tailnet")).toBe(false);
  expect(app.texts().join(" ")).toContain("添加执行机");
  await app.wait(500);
  await app.screenshot(`${shotDir}/01-add-runner-sheet-desktop.png`).catch(() => undefined);

  await app.press("add-machine-tab-cli");
  await app.waitFor("cli-install-cmd");
  await app.wait(400);
  await app.screenshot(`${shotDir}/02-add-runner-sheet-cli.png`).catch(() => undefined);
  await app.press("add-machine-sheet-confirm");

  await app.press("settings-nav-remote");
  await app.waitFor("remote-add-device-btn");
  await app.press("remote-add-device-btn");
  await app.waitFor("pairing-sheet");
  await app.waitFor("pairing-code");
  expect(app.shows("pairing-qr")).toBe(false);
  expect(app.texts().join(" ")).toContain("一次性登录码");
  await app.wait(500);
  await app.screenshot(`${shotDir}/05-pair-client-sheet.png`).catch(() => undefined);
});

test("Scenario 2 runner detail shows Move server here entry on native macOS", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  const app = await open("./DeviceRolesRunnerDetailFixture.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: baseStorage(),
    network: baseNetwork(),
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-machines");
  await app.waitFor("machine-migrate-server-m-mini");
  await app.wait(500);
  await app.screenshot(`${shotDir}/03-runner-detail-migrate-entry.png`).catch(() => undefined);
});

test("ServerConnectionSheet opened for Scenario 2/3 shows preset runner banner and dual role toggles", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  const app = await open("./DeviceRolesMigrationFixture.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: baseStorage(),
    network: baseNetwork(),
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-remote");
  await app.waitFor("server-sheet");
  await app.waitFor("migration-selected-runner-banner");
  await app.waitFor("migration-target-runner-toggle");
  await app.waitFor("migration-local-runner-toggle");
  expect(app.shows("sign-in-run-tasks-here")).toBe(false);
  await app.wait(500);
  await app.screenshot(`${shotDir}/04-server-migration-sheet-roles.png`).catch(() => undefined);
});

test("desktop sign-in screen shows default-on 'Also run tasks on this computer' toggle", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  const app = await openChinese("./DesktopSignInFixture.tsx", {
    platform: "macos",
    width: 1100,
    height: 760,
    colorScheme: "light",
    storage: {},
    network: {},
  });

  await app.waitFor("sign-in-run-tasks-here");
  expect(app.texts().join(" ")).toContain("同时作为执行机接收任务");
  await app.wait(500);
  await app.screenshot(`${shotDir}/06-desktop-signin-runner-toggle.png`).catch(() => undefined);
});
