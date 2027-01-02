import { expect, test, type StubRequest } from "nsh/test";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const BRIDGE = "http://127.0.0.1:4199";
const LOCAL_SERVER = "http://127.0.0.1:8787";
const CLOUD_SERVER = "https://cloud.example.com";
const OWNER_TOKEN = "a".repeat(64);
const CLOUD_TOKEN = "b".repeat(64);

const BOOTSTRAP = {
  teamId: "team-demo",
  githubLogin: "octocat",
  user: { id: "u1", name: "Ada Lovelace", displayName: "Ada Lovelace" },
  projects: [{ id: "p1", name: "cairn", icon: "folder", color: null }],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  todos: [],
  machines: [{ id: "m1", name: "MacBook Pro", kind: "local", online: true }],
};

test("one-click cloud migration sheet forwards bootstrap/cleanup/litestream options and renders post-migration summary", async () => {
  const moveBodies: Array<Record<string, unknown>> = [];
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
        name: "This computer",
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
        body: { origin: LOCAL_SERVER, serverRunning: true, lastBootError: null, authToken: OWNER_TOKEN },
      },
      [`GET ${BRIDGE}/host/tray`]: {
        status: 200,
        body: { runner: "on", keepAwake: "system", lidClosedAvailable: true, activeHostId: "local", activeOrigin: LOCAL_SERVER, machineId: "m1" },
      },
      [`GET ${BRIDGE}/host/awake`]: {
        status: 200,
        body: { mode: "off", runnerActive: true, active: false, keepAwake: "system" },
      },
      [`POST ${BRIDGE}/host/presence/*`]: { status: 200, body: { ok: true, status: 200 } },
      [`GET ${BRIDGE}/host/lan-hosts`]: { status: 200, body: { hosts: [] } },
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/machine-enrollments": { status: 200, body: { enrollments: [] } },
      "GET *api/remote/routes": { status: 200, body: { environmentId: "env-local-1", routes: [] } },
      "GET *api/remote/devices": { status: 200, body: [] },
      "GET *api/server/lan-hosts": { status: 200, body: { hosts: [] } },
      "GET *api/auth/me": { status: 200, body: { user: { id: "u1", name: "Ada Lovelace" } } },
      "POST *api/server/host-migration/move": (req: StubRequest) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : req.body ?? {}) as Record<string, unknown>;
        moveBodies.push(body);
        return {
          status: 200,
          body: {
            moved: true,
            counts: { projects: 1, tasks: 3, messages: 8 },
            bootstrapped: true,
            targetOrigin: CLOUD_SERVER,
            healthVerified: true,
            localBackup: {
              path: "/tmp/cairn-backups/host-migration-2026.tar.gz",
              bytes: 32768,
              sha256: "abcdef0123456789fedcba9876543210",
            },
            localDataDeleted: true,
            litestream: {
              enabled: true,
              bucket: "cairn-backups",
              restoreDrillTimer: "cairn-litestream-restore-drill.timer",
              recoveryCommand: "litestream restore -o /var/lib/cairn/cairn.db s3://cairn-backups/cairn.db",
            },
          },
        };
      },
    },
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-remote");
  await app.waitFor("move-to-server-btn");
  await app.press("move-to-server-btn");
  await app.waitFor("cloud-migration-options");

  await app.press("migration-cloud-options-toggle");
  await app.waitFor("migration-bootstrap-toggle");
  await app.nativeEvent("migration-bootstrap-toggle", "change", { checked: true });
  await app.waitFor("migration-ssh-target-input");
  await app.type("migration-ssh-target-input", "cairn-vps");
  await app.type("migration-litestream-bucket-input", "cairn-backups");
  await app.nativeEvent("migration-delete-local-toggle", "change", { checked: true });

  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.wait(300);
  await app.screenshot(`${shotDir}/cloud-migration-sheet-light.png`).catch(() => undefined);

  const layoutOpts = { siblingTestIds: ["migration-bootstrap-toggle", "migration-delete-local-toggle"] };
  const beforeModeSnap = captureLayoutSnapshot(app, layoutOpts);
  await app.press("pairing-mode-token");
  assertZeroLayoutShift(beforeModeSnap, captureLayoutSnapshot(app, layoutOpts), 1);
  await app.type("pairing-url-input", CLOUD_SERVER);
  await app.type("pairing-token-input", CLOUD_TOKEN);
  await app.press("pairing-confirm");

  await app.waitFor("migration-summary-card");
  expect(moveBodies).toHaveLength(1);
  expect(moveBodies[0]).toMatchObject({
    targetOrigin: CLOUD_SERVER,
    targetAuthToken: CLOUD_TOKEN,
    enrollLocalRunner: true,
    enrollTargetRunner: true,
    repointOtherRunners: true,
    compactLocalBackup: true,
    deleteLocalAfterVerified: true,
    bootstrapTarget: {
      transport: "tailscale",
      target: "cairn-vps",
      litestream: { bucket: "cairn-backups" },
    },
  });

  const texts = app.texts().join(" ");
  expect(texts).toContain("host-migration-2026.tar.gz");
  expect(texts).toContain("litestream restore");
  await app.wait(300);
  await app.screenshot(`${shotDir}/cloud-migration-summary-light.png`).catch(() => undefined);

});
