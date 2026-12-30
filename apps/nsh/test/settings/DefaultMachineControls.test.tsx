import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported") && !msg.includes("No such file or directory")) throw err;
  }
}

test("hydrates bootstrap.defaultMachineId, persists Set Default from Sidebar, and exposes Set Default + Accept Auto-Dispatch in Devices with rollback", async () => {
  const patches: Array<{ id: string; body: Record<string, unknown> }> = [];
  let failM2Default = true;

  const machines = [
    {
      id: "m1",
      name: "Studio Mac",
      hostname: "studio.local",
      online: true,
      acceptsAutoDispatch: true,
      capabilities: {
        os: "macos",
        arch: "arm64",
        runtimes: [{ runtime: "claude", installState: "available", authState: "logged_in", version: "2.1.0" }],
      },
    },
    {
      id: "m2",
      name: "Linux Build",
      hostname: "build-01.local",
      online: true,
      acceptsAutoDispatch: true,
      capabilities: {
        os: "linux",
        arch: "x64",
        runtimes: [{ runtime: "claude", installState: "available", authState: "logged_in", version: "2.1.0" }],
      },
    },
  ];

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          defaultMachineId: "m2",
          projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          todos: [],
          machines,
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/apps*": { status: 200, body: { apps: [] } },
      "PATCH *api/machines/m1": (req) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : req.body) as Record<string, unknown>;
        patches.push({ id: "m1", body });
        return { status: 200, body: { ...machines[0], ...body } };
      },
      "PATCH *api/machines/m2": (req) => {
        const body = (typeof req.body === "string" ? JSON.parse(req.body) : req.body) as Record<string, unknown>;
        patches.push({ id: "m2", body });
        if (body.isDefault === true && failM2Default) {
          return { status: 500, body: { error: "server_error" } };
        }
        return { status: 200, body: { ...machines[1], ...body } };
      },
    },
  });

  await app.waitFor("right-toggle-btn");
  await app.keyboard.press("mod+shift+e");
  await app.waitFor("place-popover-window");
  await app.waitFor("place-option-m1");
  await app.press("place-option-m1");
  await app.waitFor("place-set-default-m1");
  await maybeShoot(app, "sidebar-default-machine");

  await app.press("place-set-default-m1");
  await app.waitUntil(() => patches.some((p) => p.id === "m1" && p.body.isDefault === true));
  await app.waitUntil(() => !app.shows("place-set-default-m1"));
  await app.waitFor("toast-banner");
  expect(app.count("toast-banner")).toBe(1);

  await app.keyboard.press("escape");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-machines");
  await app.press("settings-nav-machines");
  await app.waitFor("settings-machines-section");
  await app.waitFor("inspect-m2");
  await app.press("inspect-m2");
  await app.waitFor("machine-detail-m2");
  await app.waitFor("machine-detail-set-default-m2");
  await app.waitFor("machine-detail-auto-dispatch-m2");
  await maybeShoot(app, "devices-detail-controls");

  await app.press("machine-detail-set-default-m2");
  await app.waitUntil(() => patches.some((p) => p.id === "m2" && p.body.isDefault === true));
  await app.waitFor("machine-detail-set-default-m2");
  await app.waitFor("toast-banner");
  expect(app.count("toast-banner")).toBe(1);
  await maybeShoot(app, "settings-default-machine-error-toast");

  failM2Default = false;
  await app.press("machine-detail-set-default-m2");
  await app.waitFor("machine-detail-default-badge-m2");
  await app.waitFor("toast-banner");
  expect(app.count("toast-banner")).toBe(1);
  await maybeShoot(app, "settings-default-machine-success-toast");

  expect(app.shows("machine-detail-auto-dispatch-m2")).toBe(true);
  try {
    await app.nativeEvent("machine-detail-auto-dispatch-m2", "change", { checked: false });
    await app.waitUntil(() => patches.some((p) => p.id === "m2" && p.body.acceptsAutoDispatch === false));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("headless only")) throw err;
  }
});
