import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

const WORLD_WITH_MACS = {
  ...NETWORK,
  "GET *api/bootstrap": {
    status: 200,
    body: {
      teamId: "team-demo",
      user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
      projects: [
        { id: "p1", name: "cairn", group: "项目" },
        { id: "p2", name: "offer", group: "项目" },
      ],
      todos: [
        {
          id: "t1",
          title: "Deploy canary",
          projectId: "p1",
          section: "working",
          phase: "running",
          seqNum: 1,
          lastRunAt: 1700000005000,
          execution: { runtime: "claude", machineId: "m-studio" },
        },
        {
          id: "t2",
          title: "Archive old logs",
          projectId: "p2",
          section: "resolved",
          phase: "done",
          seqNum: 2,
          lastRunAt: 1700000001000,
          execution: { runtime: "codex", machineId: "m-air" },
        },
      ],
      machines: [
        {
          id: "m-studio",
          name: "Mac Studio",
          hostname: "mac-studio.local",
          online: true,
          capabilities: { computerName: "Mac Studio", osPlatform: "darwin" },
        },
        {
          id: "m-air",
          name: "MacBook Air",
          hostname: "macbook-air.local",
          online: true,
          capabilities: { computerName: "MacBook Air", osPlatform: "darwin" },
        },
      ],
      chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
    },
  },
  "GET *api/conversations/*": {
    status: 200,
    body: {
      messages: [
        { id: "m1", role: "user", content: "Check the iOS release build.", createdAt: 1700000000000 },
        { id: "m2", role: "assistant", content: "All checks are green on iOS Simulator.", createdAt: 1700000001000 },
      ],
    },
  },
};

test("iOS renders canonical Mac Studio/MacBook Air icons, worker harness icons on recent sessions, PhoneTabs long-press menu, and omits AI disclaimer", async () => {
  const app = await open("../../App.tsx", {
    platform: "ios",
    colorScheme: "dark",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: WORLD_WITH_MACS,
  });

  await app.waitFor("conversation-pane");
  await app.waitFor("composer-bar");
  expect(app.shows("phone-ai-disclaimer")).toBe(false);
  expect(app.texts().join(" ")).not.toContain("Cairn 由 AI 驱动");
  await app.wait(200);
  await app.screenshot(`${SHOT_DIR}/01-ios-chat-no-disclaimer.png`).catch(() => undefined);

  await app.press("phone-sessions");
  await app.waitFor("phone-sessions-sheet");
  await app.waitFor("device-mark-asset-mac-studio");
  await app.waitFor("device-mark-asset-macbook-air");
  await app.waitFor("phone-session-recent-t2");
  await app.wait(200);
  await app.screenshot(`${SHOT_DIR}/02-ios-sessions-canonical-icons.png`).catch(() => undefined);

  await app.press("phone-sessions-close");
  await app.waitUntil(() => app.count("phone-sessions-sheet") === 0);

  await app.press("phone-tab-tabs");
  await app.waitFor("phone-tabs");
  await app.press("phone-tabs-add");
  await app.waitFor("phone-tabs-new-sheet");
  await app.press("phone-tabs-new-option-tasks");
  await app.waitFor("task-row-t1");

  await app.longPress("task-row-t1");
  await app.waitFor("phone-menu");
  expect(app.texts().some((txt) => txt.includes("删除") || txt.includes("Delete"))).toBe(true);
  await app.wait(200);
  await app.screenshot(`${SHOT_DIR}/03-ios-phonetabs-task-longpress.png`).catch(() => undefined);

  await app.press("text:打开任务详情");
  await app.waitUntil(() => app.count("phone-menu") === 0);
  await app.waitFor("phone-tabs-item-task-thread");
  expect(app.texts().join(" ")).not.toContain("Not Found");

  await app.longPress("phone-tabs-item-task-thread");
  await app.waitFor("phone-menu");
  await app.wait(200);
  await app.screenshot(`${SHOT_DIR}/04-ios-phonetabs-pill-longpress.png`).catch(() => undefined);
  await app.press("text:关闭标签页");
  await app.waitUntil(() => app.count("phone-tabs-item-task-thread") === 0);
});

test("PhoneTabs long-press delete handles server failure cleanly without losing the task row", async () => {
  const app = await open("../../App.tsx", {
    platform: "ios",
    colorScheme: "dark",
    storage: { ...SIGNED_IN, [STORAGE_KEYS.APPEARANCE]: "dark" },
    network: {
      ...WORLD_WITH_MACS,
      "POST *api/todos/*/archive": { status: 500, body: { error: "server unavailable" } },
    },
  });

  await app.waitFor("phone-tab-dock");
  await app.press("phone-tab-tabs");
  await app.waitFor("phone-tabs");
  await app.press("phone-tabs-add");
  await app.waitFor("phone-tabs-new-sheet");
  await app.press("phone-tabs-new-option-tasks");
  await app.waitFor("task-row-t1");

  await app.longPress("task-row-t1");
  await app.waitFor("phone-menu");
  await app.press("text:归档任务");
  await app.waitUntil(() => app.count("phone-menu") === 0);
  await app.wait(300);
  expect(app.shows("task-row-t1")).toBe(true);
});
