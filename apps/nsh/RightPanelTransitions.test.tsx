import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const SHOT_DIR = "dist/nsh-screenshots";

async function capture(app: { screenshot: (path: string) => Promise<unknown> }, name: string) {
  await app.screenshot(`${SHOT_DIR}/${name}.png`).catch(() => undefined);
}

const BOOT = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
  machines: [{ id: "m1", name: "Mac mini", displayName: "Mac mini", online: true, vendors: [], capabilities: { osPlatform: "darwin" } }],
  todos: [
    {
      id: "t-worker-1",
      title: "同步右侧面板折叠动画与最大化平滑过渡验证任务",
      projectId: "p1",
      section: "running",
      phase: "running",
      seqNum: 1,
    },
    {
      id: "t-worker-2",
      title: "Verify compact tab strip overflow handling",
      projectId: "p1",
      section: "needs_input",
      phase: "waiting",
      seqNum: 2,
    },
  ],
  chiefThreads: [{ id: "thread-p1", projectId: "p1" }],
  coordinatorChief: { threadId: "coord-1", chief: { conversationId: "coord-1" } },
};

test("RightPanel collapse sync and right-expand maximize/restore transitions", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: BOOT },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "m1", role: "user", content: "请检查右侧面板折叠和最大化动画同步性。", createdAt: 1_790_000_000_000 },
            {
              id: "m2",
              role: "assistant",
              content: "已将 RightPanel 折叠统一到 180ms 时钟，并为最大化/还原接入平滑布局动画。",
              createdAt: 1_790_000_002_000,
            },
          ],
        },
      },
    } as never,
  });

  await app.waitFor("right-toggle-btn");
  await app.wait(600);

  await app.press("right-toggle-btn");
  await app.waitFor("right-expand-btn");
  await app.wait(700);
  const normalPanel = app.layout("right-panel")!;
  const normalTrack = app.layout("right-tab-track")!;
  expect(normalPanel.width).toBeGreaterThan(250);
  expect(normalTrack.width).toBeGreaterThan(100);
  await capture(app, "pr7808-right-normal");

  await app.press("right-expand-btn");
  await app.wait(800);
  const expandedPanel = app.layout("right-panel")!;
  const expandedTrack = app.layout("right-tab-track")!;
  expect(expandedPanel.width).toBeGreaterThan(normalPanel.width + 200);
  expect(expandedTrack.width).toBeGreaterThan(normalTrack.width + 200);
  await capture(app, "pr7808-right-expanded");

  await app.press("right-expand-btn");
  await app.wait(800);
  const restoredPanel = app.layout("right-panel")!;
  expect(Math.abs(restoredPanel.width - normalPanel.width)).toBeLessThanOrEqual(4);
  await capture(app, "pr7808-right-restored");

  await app.press("right-close-btn");
  await app.wait(800);
  expect(app.layout("right-panel")).toBeNull();
  await capture(app, "pr7808-right-collapsed");

  await app.press("right-toggle-btn");
  await app.waitFor("right-expand-btn");
  await app.wait(700);
  await app.press("right-expand-btn");
  await app.wait(700);
  await app.press("right-close-btn");
  await app.wait(800);
  await app.press("right-toggle-btn");
  await app.waitFor("right-expand-btn");
  await app.wait(700);
  const reopenedPanel = app.layout("right-panel")!;
  expect(Math.abs(reopenedPanel.width - normalPanel.width)).toBeLessThanOrEqual(4);
});
