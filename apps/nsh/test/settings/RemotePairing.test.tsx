import { expect, test, type StubRequest } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const BRIDGE = "http://127.0.0.1:4199";
const LOCAL_SERVER = "http://127.0.0.1:8787";
const OWNER_TOKEN = "a".repeat(64);

const BOOTSTRAP = {
  teamId: "team-demo",
  githubLogin: "octocat",
  user: { id: "u1", name: "Ada Lovelace", displayName: "Ada Lovelace" },
  projects: [{ id: "p1", name: "cairn", icon: "folder", color: null }],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  todos: [],
  machines: [{ id: "m1", name: "MacBook Pro", kind: "local", online: true }],
};

async function openLocalDesktopApp(options: {
  routes: Array<{ kind: "lan" | "tailnet"; url: string }>;
  serverUrl: string | null;
  hostPairingLink?: string;
}) {
  const seenAuth: Array<{ url: string; auth?: string }> = [];
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({
        id: "this-computer",
        name: "这台电脑",
        url: null,
        token: "this-computer",
        source: "this-computer",
      }),
    },
    modules: {
      os: { homedir: () => "/nobody" },
      "cairn/native": {
        "LocalHost.available": true,
        "LocalHost.start": async () => ({ url: BRIDGE, token: "bridge-key" }),
        "LocalHost.stop": async () => {},
      },
    },
    network: {
      [`GET ${BRIDGE}/host/boot`]: {
        status: 200,
        body: {
          origin: LOCAL_SERVER,
          serverRunning: true,
          lastBootError: null,
          authToken: OWNER_TOKEN,
        },
      },
      [`GET ${BRIDGE}/host/tray`]: {
        status: 200,
        body: {
          runner: "on",
          keepAwake: "system",
          lidClosedAvailable: true,
          activeHostId: "local",
          activeOrigin: LOCAL_SERVER,
          machineId: "m1",
        },
      },
      [`GET ${BRIDGE}/host/awake`]: {
        status: 200,
        body: { mode: "off", runnerActive: true, active: false, keepAwake: "system" },
      },
      [`POST ${BRIDGE}/host/presence/*`]: { status: 200, body: { ok: true, status: 200 } },
      "GET *api/bootstrap": (req: StubRequest) => {
        seenAuth.push({ url: req.url, auth: req.headers.authorization });
        return { status: 200, body: BOOTSTRAP };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": { status: 200, body: { enrollments: [] } },
      "GET *api/remote/routes": (req: StubRequest) => {
        seenAuth.push({ url: req.url, auth: req.headers.authorization });
        return { status: 200, body: { environmentId: "env-local-1", routes: options.routes } };
      },
      "GET *api/remote/devices": (req: StubRequest) => {
        seenAuth.push({ url: req.url, auth: req.headers.authorization });
        return { status: 200, body: [] };
      },
      "POST *api/remote/pairing": (req: StubRequest) => {
        seenAuth.push({ url: req.url, auth: req.headers.authorization });
        return {
          status: 201,
          body: {
            id: "grant-1",
            code: "PAIR-CODE-8138-XYZ",
            expiresAt: Date.now() + 300_000,
            environmentId: "env-local-1",
            serverUrl: options.serverUrl,
            routes: options.routes,
            ...(options.hostPairingLink ? { hostPairingLink: options.hostPairingLink } : {}),
          },
        };
      },
    },
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-advanced");
  await app.press("settings-nav-machines");
  await app.waitFor("pairing-new");
  return { app, seenAuth };
}

test("embedded desktop server forwards owner auth token and renders reachable Tailscale/LAN pairing QR instead of 127.0.0.1", async () => {
  const tailnetUrl = "http://100.64.0.10:8787";
  const lanUrl = "http://192.168.1.20:8787";
  const { app, seenAuth } = await openLocalDesktopApp({
    routes: [
      { kind: "tailnet", url: tailnetUrl },
      { kind: "lan", url: lanUrl },
    ],
    serverUrl: tailnetUrl,
    hostPairingLink: `cairn://pair?url=${encodeURIComponent(tailnetUrl)}&code=PAIR-CODE-8138-XYZ&env=env-local-1`,
  });

  // All local server calls carry the real owner token from desktop-host boot.
  await app.waitUntil(() => seenAuth.some((r) => r.url.includes("/api/remote/routes")));
  for (const call of seenAuth) {
    expect(call.auth).toBe(`Bearer ${OWNER_TOKEN}`);
  }

  // RemoteSection shows the real reachable addresses, never 127.0.0.1.
  const remoteTexts = app.texts().join(" ");
  expect(remoteTexts).toContain(tailnetUrl);
  expect(remoteTexts).toContain(lanUrl);
  expect(remoteTexts).not.toContain("127.0.0.1");
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.wait(700);
  await app.screenshot(`${shotDir}/remote-section-light.png`).catch(() => undefined);

  // Open PairingSheet and verify QR + copied link + Server URL use the reachable Tailscale URL, never 127.0.0.1.
  await app.press("pairing-new");
  await app.chooseMenuItem("配对新设备");
  await app.waitFor("pairing-sheet");
  await app.waitFor("pairing-qr");
  await app.waitFor("pairing-code");

  const sheetTexts = app.texts().join(" ");
  expect(sheetTexts).toContain(tailnetUrl);
  expect(sheetTexts).not.toContain("127.0.0.1");

  await app.press("pairing-copy-link");
  await app.waitUntil(() => (app.clipboard() ?? "").includes("cairn://pair?"));
  const tailnetLink = app.clipboard() ?? "";
  expect(tailnetLink).toContain(encodeURIComponent(tailnetUrl));
  expect(tailnetLink).not.toContain("127.0.0.1");

  await app.wait(900);
  await app.screenshot(`${shotDir}/remote-pairing-sheet-light.png`).catch(() => undefined);

  // Switch to LAN route when multiple routes exist and confirm the link updates live.
  await app.waitFor("pairing-origin-picker");
  await app.press("pairing-origin-picker");
  await app.chooseMenuItem(`局域网地址 · ${lanUrl}`);
  await app.press("pairing-copy-link");
  await app.waitUntil(() => (app.clipboard() ?? "").includes(encodeURIComponent(lanUrl)));
  expect(app.clipboard() ?? "").not.toContain("127.0.0.1");
  await app.wait(900);
  await app.screenshot(`${shotDir}/remote-pairing-lan-light.png`).catch(() => undefined);
});

test("when no reachable non-loopback route exists, RemoteSection and PairingSheet never show 127.0.0.1", async () => {
  const { app } = await openLocalDesktopApp({
    routes: [],
    serverUrl: null,
  });

  await app.waitFor("text:暂未检测到远程地址");
  expect(app.texts().join(" ")).not.toContain("127.0.0.1");

  await app.press("pairing-new");
  await app.chooseMenuItem("配对新设备");
  await app.waitFor("pairing-sheet");
  await app.waitFor("pairing-code");

  expect(app.shows("pairing-qr")).toBe(false);
  expect(app.shows("pairing-no-remote-url")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("127.0.0.1");
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.wait(900);
  await app.screenshot(`${shotDir}/remote-pairing-offline-light.png`).catch(() => undefined);
});
