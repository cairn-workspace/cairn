import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const GB = 1024;

const CLEANUP = [
  { id: "worktrees", sizeMb: 18 * GB },
  { id: "caches", sizeMb: 11 * GB },
  { id: "logs", sizeMb: 512 },
];

const start = (todo: Record<string, unknown> = {}, cleanup: unknown = undefined, cleaned = { status: 200, body: { freedMb: 17 * GB } as unknown }) =>
  open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
          projects: [{ id: "p1", name: "cairn", group: "项目" }],
          todos: [{ id: "t1", title: "补上登录测试", projectId: "p1", section: "working", phase: "queued", seqNum: 3, ...todo }],
          machines: [
            { id: "m1", name: "studio-mini", online: true, capabilities: { workspaceDisk: { freeMb: 21 * GB, location: { totalMb: 228 * GB } }, cleanup } },
          ],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
        },
      },
      "POST *machines/m1/cleanup": cleaned,
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

test("a full disk stays in the sidebar until it is looked at or put away", async () => {
  const app = await start();
  await app.waitFor("disk-card");
  expect(app.shows("text:磁盘还剩 21\u00a0GB")).toBe(true);
  expect(app.shows("text:studio-mini")).toBe(true);
  const mark = app.layout("disk-card-machine")!;
  expect(mark.x < app.layout("text:studio-mini")!.x).toBe(true);
  expect(app.shows("text:清理空间")).toBe(false);
  await app.press("disk-card-open");
  await app.waitFor("machine-detail-back");
  await app.press("disk-card-close");
  await app.waitUntil(() => !app.shows("disk-card"));
});

test("a machine that says what it can clear shows its own sizes, and the toast tells what was really freed", async () => {
  const app = await start({}, CLEANUP);
  await app.waitFor("text:清理空间");
  await app.press("disk-card-open");
  await app.waitFor("disk-cleanup-sheet");
  expect(app.shows("text:18.0\u00a0GB")).toBe(true);
  expect(app.shows("text:512\u00a0MB")).toBe(true);
  expect(app.shows("text:预计释放 29.0\u00a0GB")).toBe(true);
  await app.press("disk-cleanup-caches");
  await app.waitFor("text:预计释放 18.0\u00a0GB");
  const before = app.requests().filter((r) => r.url.includes("api/bootstrap")).length;
  await app.keyboard.press("mod+enter");
  await app.waitFor("text:已在 studio-mini 释放 17.0\u00a0GB");
  const sent = app.requests().find((r) => r.url.endsWith("/machines/m1/cleanup"));
  await app.waitUntil(() => app.requests().filter((r) => r.url.includes("api/bootstrap")).length > before);
  expect(JSON.stringify(sent)).toContain("worktrees");
  expect(JSON.stringify(sent)).not.toContain("caches");
});

test("a clean-up that fails says so and keeps the sheet open", async () => {
  const app = await start({}, CLEANUP, { status: 500, body: { error: "目录正在使用" } });
  await app.waitFor("text:清理空间");
  await app.press("disk-card-open");
  await app.waitFor("disk-cleanup-sheet-confirm");
  await app.press("disk-cleanup-sheet-confirm");
  await app.waitUntil(() => app.texts().some((text) => text.startsWith("没有清理：")));
  expect(app.shows("disk-cleanup-sheet")).toBe(true);
  expect(app.texts().some((text) => text.includes("释放") && text.startsWith("已在"))).toBe(false);
});

test("a task without a log says what it waits for and where it runs", async () => {
  const app = await start({ execution: { runtime: "claude", modelId: "claude-opus-5-6", machineId: "m1" }, spec: "补上登录测试" });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("task-before-log-state");
  const shown = app.texts().join(" ");
  expect(shown).toContain("准备开工");
  expect(shown).toContain("准备开工 claude-opus-5-6 studio-mini");
});
