import { expect, test } from "nsh/test";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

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

async function openRemoteSettings(options: {
  routes: Array<{ kind: "lan" | "tailnet"; url: string }>;
  serverUrl: string | null;
  hostPairingLink?: string;
}) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: {
      [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({
        id: "local-embedded",
        name: "这台电脑",
        url: LOCAL_SERVER,
        token: OWNER_TOKEN,
        source: "manual",
      }),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/teams/team-demo/projects*": { status: 200, body: BOOTSTRAP.projects },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": { status: 200, body: { enrollments: [] } },
      "GET *api/remote/routes": {
        status: 200,
        body: { environmentId: "env-local-1", routes: options.routes },
      },
      "GET *api/remote/devices": { status: 200, body: [] },
      "POST *api/remote/pairing": {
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
      },
    },
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-advanced");
  await app.press("settings-nav-machines");
  await app.waitFor("pairing-new");
  return app;
}

test("native RemoteSection and PairingSheet render reachable Tailscale/LAN QR and route switcher without 127.0.0.1", async () => {
  const tailnetUrl = "http://100.64.0.10:8787";
  const lanUrl = "http://192.168.1.20:8787";
  const app = await openRemoteSettings({
    routes: [
      { kind: "tailnet", url: tailnetUrl },
      { kind: "lan", url: lanUrl },
    ],
    serverUrl: tailnetUrl,
    hostPairingLink: `cairn://pair?url=${encodeURIComponent(tailnetUrl)}&code=PAIR-CODE-8138-XYZ&env=env-local-1`,
  });

  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.waitFor(`text:${tailnetUrl}`);
  const beforeLayout = captureLayoutSnapshot(app, {
    actionButtonTestIds: ["machines-refresh", "machines-add-btn", "pairing-new"],
  });
  expect(app.texts().filter((line) => line !== LOCAL_SERVER).join(" ")).not.toContain("127.0.0.1");
  await app.wait(900);
  await app.screenshot(`${shotDir}/01-remote-section-light.png`).catch(() => undefined);

  await app.press("pairing-new");
  await app.chooseMenuItem("配对新设备");
  await app.waitFor("pairing-sheet");
  await app.waitFor("pairing-qr");
  await app.waitFor("pairing-code");
  expect(app.texts().join(" ")).toContain(tailnetUrl);
  expect(app.texts().filter((line) => line !== LOCAL_SERVER).join(" ")).not.toContain("127.0.0.1");
  await app.wait(1100);
  await app.screenshot(`${shotDir}/02-pairing-sheet-tailnet-light.png`).catch(() => undefined);

  await app.waitFor("pairing-origin-picker");
  await app.press("pairing-origin-picker");
  await app.chooseMenuItem(`局域网地址 · ${lanUrl}`);
  await app.waitFor(`text:${lanUrl}`);
  expect(app.texts().filter((line) => line !== LOCAL_SERVER).join(" ")).not.toContain("127.0.0.1");
  await app.wait(1100);
  await app.screenshot(`${shotDir}/03-pairing-sheet-lan-light.png`).catch(() => undefined);
  await app.press("pairing-sheet-cancel");
  await app.waitUntil(() => !app.shows("pairing-sheet"));
  const afterLayout = captureLayoutSnapshot(app, {
    actionButtonTestIds: ["machines-refresh", "machines-add-btn", "pairing-new"],
  });
  assertZeroLayoutShift(beforeLayout, afterLayout);
});

test("native RemoteSection and PairingSheet hide QR and never show 127.0.0.1 when offline", async () => {
  const app = await openRemoteSettings({
    routes: [],
    serverUrl: null,
  });

  await app.waitFor("text:暂未检测到远程地址");
  expect(app.texts().filter((line) => line !== LOCAL_SERVER).join(" ")).not.toContain("127.0.0.1");

  await app.press("pairing-new");
  await app.chooseMenuItem("配对新设备");
  await app.waitFor("pairing-sheet");
  await app.waitFor("pairing-code");
  expect(app.shows("pairing-qr")).toBe(false);
  expect(app.shows("pairing-no-remote-url")).toBe(true);
  expect(app.texts().filter((line) => line !== LOCAL_SERVER).join(" ")).not.toContain("127.0.0.1");
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.wait(2200);
  await app.screenshot(`${shotDir}/04-pairing-sheet-offline-light.png`).catch(() => undefined);
});
