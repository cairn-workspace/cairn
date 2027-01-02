import { expect, test } from "nsh/test";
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
  machines: [
    { id: "m1", name: "MacBook Pro", kind: "local", online: true, os: "darwin", arch: "arm64" },
    { id: "m2", name: "Mac mini", kind: "remote", online: true, os: "darwin", arch: "arm64" },
  ],
};

test("opening a machine page in settings asks that machine and switching machines asks the second machine", async () => {
  const posted: Array<{ trigger?: string; machineIds?: string[] }> = [];
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({
        id: "local-embedded",
        name: "Local",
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
      "GET *api/teams/team-demo/apps": { status: 200, body: { connectors: [] } },
      "GET *api/remote/routes": { status: 200, body: { environmentId: "env-1", routes: [] } },
      "GET *api/remote/devices": { status: 200, body: [] },
      "POST *api/teams/team-demo/accounts/quota/ensure-fresh": (req) => {
        const parsed = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
        if (parsed && typeof parsed === "object") {
          posted.push(parsed as { trigger?: string; machineIds?: string[] });
        }
        return { status: 200, body: { ok: true, dispatched: 1, machineIds: [] } };
      },
    },
  });

  await app.waitFor("project-row-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-models");
  await app.wait(150);

  await app.press("settings-nav-machines");
  await app.waitFor("inspect-m1");
  await app.press("inspect-m1");
  await app.waitFor("machine-detail-back");
  await app.wait(150);

  await app.press("machine-detail-back");
  await app.waitFor("inspect-m2");
  await app.press("inspect-m2");
  await app.waitFor("machine-detail-back");
  await app.wait(150);

  expect(posted.some((b) => b.trigger === "panel_open" && b.machineIds === undefined)).toBe(true);
  expect(posted.some((b) => b.trigger === "panel_open" && b.machineIds?.join(",") === "m1")).toBe(true);
  expect(posted.some((b) => b.trigger === "panel_open" && b.machineIds?.join(",") === "m2")).toBe(true);
});
