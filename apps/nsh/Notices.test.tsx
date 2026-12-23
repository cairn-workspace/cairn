import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const GB = 1024;

const start = (todo: Record<string, unknown> = {}) =>
  open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { "cairn.onboarded.v1": "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
          projects: [{ id: "p1", name: "cairn", group: "项目" }],
          todos: [{ id: "t1", title: "补上登录测试", projectId: "p1", section: "working", phase: "queued", seqNum: 3, ...todo }],
          machines: [
            { id: "m1", name: "studio-mini", online: true, capabilities: { workspaceDisk: { freeMb: 21 * GB, location: { totalMb: 228 * GB } } } },
          ],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

test("a full disk stays in the sidebar until it is looked at or put away", async () => {
  const app = await start();
  await app.waitFor("disk-card");
  expect(app.shows("text:磁盘还剩 21 GB")).toBe(true);
  expect(app.shows("text:studio-mini")).toBe(true);
  const mark = app.layout("disk-card-machine")!;
  expect(mark.x < app.layout("text:studio-mini")!.x).toBe(true);
  await app.press("disk-card-open");
  await app.waitFor("disk-cleanup-sheet");
  expect(app.shows("清理空间")).toBe(true);
  await app.press("disk-cleanup-machine");
  await app.waitFor("machine-detail-back");
  await app.press("disk-card-close");
  await app.waitUntil(() => !app.shows("disk-card"));
});

test("a task without a log says what it waits for and where it runs", async () => {
  const app = await start({ execution: { runtime: "claude", modelId: "claude-opus-5-6", machineId: "m1" }, request: "补上登录测试" });
  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.waitFor("task-before-log-state");
  const shown = app.texts().join(" ");
  expect(shown).toContain("准备开工");
  expect(shown).toContain("准备开工 claude-opus-5-6 studio-mini");
});
