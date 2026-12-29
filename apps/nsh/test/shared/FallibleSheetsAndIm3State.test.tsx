import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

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

test("disk cleanup sheet shows inline error on server failure with zero layout shift, dismisses, and recovers on retry", async () => {
  let attempts = 0;
  const app = await open("../../App.tsx", {
    platform: "macos", colorScheme: "light", width: 1280, height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
          projects: [{ id: "p1", name: "cairn", group: "Projects" }],
          todos: [],
          machines: [{ id: "m1", name: "studio-mini", online: true, capabilities: { workspaceDisk: { freeMb: 21 * GB, location: { totalMb: 228 * GB } }, cleanup: CLEANUP } }],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
        },
      },
      "POST *machines/m1/cleanup": () => {
        attempts += 1;
        return attempts === 1 ? { status: 500, delay: 350, body: { error: "Directory is busy" } } : { status: 200, body: { freedMb: 17 * GB } };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitFor("disk-card-open");
  await app.press("disk-card-open");
  await app.waitFor("disk-cleanup-sheet-confirm");
  await app.wait(100);

  const idleConfirm = app.layout("disk-cleanup-sheet-confirm")!;
  const idleTotal = app.layout("disk-cleanup-total")!;

  await app.press("disk-cleanup-sheet-confirm");
  await app.waitUntil(() => attempts === 1);
  await app.wait(50);

  const pendingConfirm = app.layout("disk-cleanup-sheet-confirm")!;
  const pendingTotal = app.layout("disk-cleanup-total")!;
  expect(Math.abs(pendingConfirm.width - idleConfirm.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(pendingTotal.y - idleTotal.y)).toBeLessThanOrEqual(1);

  await app.waitFor("disk-cleanup-sheet-error");
  expect(app.shows("disk-cleanup-sheet")).toBe(true);
  expect(app.texts().some((line) => line.includes("Directory is busy"))).toBe(true);

  const errorConfirm = app.layout("disk-cleanup-sheet-confirm")!;
  const errorTotal = app.layout("disk-cleanup-total")!;
  expect(Math.abs(errorConfirm.width - idleConfirm.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(errorConfirm.y - idleConfirm.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(errorTotal.y - idleTotal.y)).toBeLessThanOrEqual(1);
  await app.screenshot("dist/nsh-screenshots/01-disk-cleanup-inline-error.png").catch(() => undefined);

  await app.press("disk-cleanup-sheet-error-dismiss");
  await app.waitUntil(() => !app.shows("disk-cleanup-sheet-error"));
  expect(Math.abs(app.layout("disk-cleanup-sheet-confirm")!.y - idleConfirm.y)).toBeLessThanOrEqual(1);

  await app.press("disk-cleanup-sheet-confirm");
  await app.waitUntil(() => attempts === 2);
  await app.waitUntil(() => !app.shows("disk-cleanup-sheet"));
});

test("memory sheet shows inline error on save failure with zero layout shift, dismisses, and recovers on retry", async () => {
  let attempts = 0;
  const app = await open("../../App.tsx", {
    platform: "macos", colorScheme: "light", width: 1280, height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
          projects: [{ id: "p1", name: "cairn", group: "Projects" }],
          todos: [], machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
        },
      },
      "GET *api/teams/*/memories*": {
        status: 200,
        body: { memories: [{ id: "mem1", projectId: "p1", title: "Release rule", content: "Old note", updatedAt: "2026-12-27T00:00:00Z" }] },
      },
      "PATCH *api/teams/*/memories/mem1": () => {
        attempts += 1;
        return attempts === 1 ? { status: 500, delay: 350, body: { error: "Memory store locked" } } : { status: 200, body: { id: "mem1", projectId: "p1", title: "Release rule", content: "Updated note" } };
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
  await app.wait(100);

  const settings = app.window("settings");
  const idleConfirm = app.layout("memory-sheet-confirm")!;
  const idleDelete = app.layout("memory-delete")!;

  await app.press("memory-sheet-confirm");
  await app.waitUntil(() => attempts === 1);
  await app.wait(50);

  const pendingConfirm = app.layout("memory-sheet-confirm")!;
  const pendingDelete = app.layout("memory-delete")!;
  expect(Math.abs(pendingConfirm.width - idleConfirm.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(pendingDelete.y - idleDelete.y)).toBeLessThanOrEqual(1);

  await app.waitFor("memory-sheet-error");
  expect(app.shows("memory-sheet")).toBe(true);
  expect(app.texts().some((line) => line.includes("Memory store locked"))).toBe(true);

  const errorConfirm = app.layout("memory-sheet-confirm")!;
  const errorDelete = app.layout("memory-delete")!;
  expect(Math.abs(errorConfirm.width - idleConfirm.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(errorConfirm.y - idleConfirm.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(errorDelete.y - idleDelete.y)).toBeLessThanOrEqual(1);
  await settings.screenshot("dist/nsh-screenshots/02-memory-sheet-inline-error.png").catch(() => undefined);

  await app.press("memory-sheet-error-dismiss");
  await app.waitUntil(() => !app.shows("memory-sheet-error"));
  expect(Math.abs(app.layout("memory-sheet-confirm")!.y - idleConfirm.y)).toBeLessThanOrEqual(1);

  await app.press("memory-sheet-confirm");
  await app.waitUntil(() => attempts === 2);
  await app.waitUntil(() => !app.shows("memory-sheet"));
});

test("IM section shows inline error on approval failure with zero layout shift, dismisses, and recovers on retry", async () => {
  let attempts = 0;
  const app = await open("../../App.tsx", {
    platform: "macos", colorScheme: "light", width: 1280, height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
          projects: [], todos: [], machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
        },
      },
      "GET *api/teams/*/im/connections": { status: 200, body: { connections: [] } },
      "GET *api/teams/*/im/pairing-requests": () => ({
        status: 200,
        body: { requests: attempts >= 2 ? [] : [{ id: "r1", senderName: "Alice", platform: "slack", status: "pending" }] },
      }),
      "POST *api/teams/*/im/pairing-requests/r1/approve": () => {
        attempts += 1;
        return attempts === 1 ? { status: 500, delay: 350, body: { error: "Pairing token expired" } } : { status: 200, body: { ok: true } };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await openSettingsSection(app, "im");
  await app.waitFor("im-approve-r1");
  await app.waitFor("im-connect-wechat");
  await app.wait(100);

  const settings = app.window("settings");
  const idleApprove = app.layout("im-approve-r1")!;
  const idleChannels = app.layout("im-connect-wechat")!;

  await app.press("im-approve-r1");
  await app.waitUntil(() => attempts === 1);
  await app.wait(50);

  const pendingApprove = app.layout("im-approve-r1")!;
  const pendingChannels = app.layout("im-connect-wechat")!;
  expect(Math.abs(pendingApprove.width - idleApprove.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(pendingChannels.y - idleChannels.y)).toBeLessThanOrEqual(1);

  await app.waitFor("im-action-error");
  expect(app.texts().some((line) => line.includes("Pairing token expired"))).toBe(true);

  const errorApprove = app.layout("im-approve-r1")!;
  const errorChannels = app.layout("im-connect-wechat")!;
  expect(Math.abs(errorApprove.width - idleApprove.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(errorApprove.y - idleApprove.y)).toBeLessThanOrEqual(1);
  expect(Math.abs(errorChannels.y - idleChannels.y)).toBeLessThanOrEqual(1);
  await settings.screenshot("dist/nsh-screenshots/03-im-action-inline-error.png").catch(() => undefined);

  await app.press("im-action-error-dismiss");
  await app.waitUntil(() => !app.shows("im-action-error"));
  expect(Math.abs(app.layout("im-connect-wechat")!.y - idleChannels.y)).toBeLessThanOrEqual(1);

  await app.press("im-approve-r1");
  await app.waitUntil(() => attempts === 2);
  await app.waitUntil(() => !app.shows("im-approve-r1"));
});
