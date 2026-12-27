import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const GB = 1024;

const CLEANUP = [
  { id: "worktrees", sizeMb: 18 * GB },
  { id: "caches", sizeMb: 11 * GB },
  { id: "logs", sizeMb: 512 },
];

async function openSettingsSection(app: Awaited<ReturnType<typeof open>>, section: string) {
  await app.waitFor("text:Coordinator");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  if (!app.shows(`settings-nav-${section}`)) await app.press("settings-nav-advanced");
  await app.press(`settings-nav-${section}`);
}

test("disk cleanup sheet shows inline error on server failure, dismisses, and recovers on retry", async () => {
  let attempts = 0;
  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
          projects: [{ id: "p1", name: "cairn", group: "Projects" }],
          todos: [],
          machines: [
            { id: "m1", name: "studio-mini", online: true, capabilities: { workspaceDisk: { freeMb: 21 * GB, location: { totalMb: 228 * GB } }, cleanup: CLEANUP } },
          ],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
        },
      },
      "POST *machines/m1/cleanup": () => {
        attempts += 1;
        if (attempts === 1) {
          return { status: 500, body: { error: "Directory is busy" } };
        }
        return { status: 200, body: { freedMb: 17 * GB } };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("disk-card-open");
  await app.press("disk-card-open");
  await app.waitFor("disk-cleanup-sheet-confirm");
  await app.press("disk-cleanup-sheet-confirm");

  await app.waitFor("disk-cleanup-sheet-error");
  expect(app.shows("disk-cleanup-sheet")).toBe(true);
  expect(app.texts().some((line) => line.includes("Directory is busy"))).toBe(true);
  await app.screenshot("dist/nsh-screenshots/01-disk-cleanup-inline-error.png").catch(() => undefined);

  await app.press("disk-cleanup-sheet-error-dismiss");
  await app.waitUntil(() => !app.shows("disk-cleanup-sheet-error"));

  await app.press("disk-cleanup-sheet-confirm");
  await app.waitUntil(() => attempts === 2);
  await app.waitUntil(() => !app.shows("disk-cleanup-sheet"));
});

test("memory sheet shows inline error on save failure, dismisses, and recovers on retry", async () => {
  let attempts = 0;
  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
          projects: [{ id: "p1", name: "cairn", group: "Projects" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
        },
      },
      "GET *api/teams/*/memories*": {
        status: 200,
        body: {
          memories: [{ id: "mem1", projectId: "p1", title: "Release rule", content: "Old note", updatedAt: "2026-12-27T00:00:00Z" }],
        },
      },
      "PATCH *api/teams/*/memories/mem1": () => {
        attempts += 1;
        if (attempts === 1) {
          return { status: 500, body: { error: "Memory store locked" } };
        }
        return { status: 200, body: { id: "mem1", projectId: "p1", title: "Release rule", content: "Updated note" } };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await openSettingsSection(app, "projects");
  await app.waitFor("settings-project-row-p1");
  await app.press("settings-project-row-p1");
  await app.waitFor("memory-row-mem1");
  await app.press("memory-row-mem1");
  await app.waitFor("memory-editor");
  await app.type("memory-editor", "Updated note");
  await app.press("memory-sheet-confirm");

  await app.waitFor("memory-sheet-error");
  expect(app.shows("memory-sheet")).toBe(true);
  expect(app.texts().some((line) => line.includes("Memory store locked"))).toBe(true);
  await app.screenshot("dist/nsh-screenshots/02-memory-sheet-inline-error.png").catch(() => undefined);

  await app.press("memory-sheet-error-dismiss");
  await app.waitUntil(() => !app.shows("memory-sheet-error"));

  await app.press("memory-sheet-confirm");
  await app.waitUntil(() => attempts === 2);
  await app.waitUntil(() => !app.shows("memory-sheet"));
});

test("IM section shows inline error on approval failure, dismisses, and recovers on retry", async () => {
  let attempts = 0;
  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
        },
      },
      "GET *api/teams/*/im/connections": {
        status: 200,
        body: { connections: [] },
      },
      "GET *api/teams/*/im/pairing-requests": () => ({
        status: 200,
        body: {
          requests: attempts >= 2 ? [] : [{ id: "r1", senderName: "Alice", platform: "slack", status: "pending" }],
        },
      }),
      "POST *api/teams/*/im/pairing-requests/r1/approve": () => {
        attempts += 1;
        if (attempts === 1) {
          return { status: 500, body: { error: "Pairing token expired" } };
        }
        return { status: 200, body: { ok: true } };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await openSettingsSection(app, "im");
  await app.waitFor("im-approve-r1");
  await app.press("im-approve-r1");

  await app.waitFor("im-action-error");
  expect(app.texts().some((line) => line.includes("Pairing token expired"))).toBe(true);
  await app.screenshot("dist/nsh-screenshots/03-im-action-inline-error.png").catch(() => undefined);

  await app.press("im-action-error-dismiss");
  await app.waitUntil(() => !app.shows("im-action-error"));

  await app.press("im-approve-r1");
  await app.waitUntil(() => attempts === 2);
  await app.waitUntil(() => !app.shows("im-approve-r1"));
});
