import { expect, test, type StubResponse } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { richTimelineFixture } from "./rich-timeline-fixture";

const say = (id: string, role: string, content: unknown, at: number, origin?: string) => ({
  id,
  role,
  content,
  createdAt: at,
  ...(origin ? { origin } : {}),
});

const made = (id: string, result: unknown, at: number) =>
  say(
    id,
    "assistant",
    {
      kind: "toolcall",
      call: { id, name: "dispatch_task", arguments: { title: id }, result, startedAt: at - 1, endedAt: at },
    },
    at,
  );

const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId,
  runEpoch: 1,
  oarSeq: globalSeq,
  globalSeq,
  at: 1_790_000_000_000 + globalSeq * 1000,
  kind,
  payload,
});

const page = (...records: ReturnType<typeof rec>[]): StubResponse => ({
  status: 200,
  body: { records, summary: {}, latestGlobalSeq: records.at(-1)?.globalSeq ?? 0 },
});

const sse = (): StubResponse => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: ": open\n\n",
  parts: [],
  open: true,
});

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) {
      throw err;
    }
  }
}

const COORD_MESSAGES = [
  say("m1", "user", "把登录跳转修复并补上回归测试。", 1_790_000_001_000, "user"),
  say("m2", "assistant", "已经交给后台任务处理，有进展我再同步。", 1_790_000_002_000),
  made("d1", { id: "t-oar" }, 1_790_000_003_000),
  made("d2", { id: "t-legacy" }, 1_790_000_004_000),
];

const LEGACY_MESSAGES = [
  say("l1", "user", "先定位来源标注漏掉的原因。", 1_790_000_010_000, "task-prompt"),
  say("l2", "assistant", "已定位到渲染分支缺少来源参数。", 1_790_000_020_000),
  say("l3", "user", "我自己补一句：保持现有样式不变。", 1_790_000_030_000, "user"),
  say("l4", "assistant", "收到，完全复用现有组件。", 1_790_000_040_000),
  say("l5", "user", "Coordinator 转达：顺便确认移动端也一致。", 1_790_000_050_000, "synthetic"),
  say("l6", "assistant", "已确认桌面与移动端共用组件。", 1_790_000_060_000),
];

function start(platform: "macos" | "ios" = "macos", legacyMessages: readonly unknown[] = LEGACY_MESSAGES) {
  return open("../../App.tsx", {
    platform,
    width: platform === "ios" ? 393 : 1280,
    height: platform === "ios" ? 852 : 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1", [STORAGE_KEYS.APPEARANCE]: "light" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos: [
            {
              id: "t-oar",
              title: "修复登录跳转",
              projectId: "p1",
              section: "working",
              phase: "building",
              seqNum: 12,
              sourceRef: "chief:coord-1",
              oarSessionId: "oar-t-origin",
              execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
            },
            {
              id: "t-legacy",
              title: "补齐会话来源标注",
              projectId: "p1",
              section: "working",
              phase: "building",
              seqNum: 13,
              sourceRef: "chief:coord-1",
              latestBuildId: "build-legacy-1",
              execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
            },
          ],
          machines: [{ id: "m1", name: "Mac mini", kind: "local", online: true }],
          chiefThreads: [{ id: "coord-1", title: "发布统筹" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/build-legacy-1/messages*": {
        status: 200,
        body: {
          messages: legacyMessages,
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: COORD_MESSAGES } },
      "GET *api/oar/sessions?kind=*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-t-origin/records*": page(
        rec("oar-t-origin", 1, "user", { text: "修复 OAuth 登录完成后未跳回原页面。" }),
        rec("oar-t-origin", 2, "assistant", { text: "已定位回调参数丢失并修复。" }),
        rec("oar-t-origin", 3, "user", { text: "我自己补充：顺便验证深链恢复。", origin: "user" }),
        rec("oar-t-origin", 4, "assistant", { text: "已补充深链恢复校验。" }),
        rec("oar-t-origin", 5, "user", {
          text: "Coordinator 转达：确认失败后能重新发起登录。",
          origin: "synthetic",
        }),
        rec("oar-t-origin", 6, "assistant", { text: "已补充失败重登测试，全部通过。" }),
      ),
      "GET *api/oar/sessions/*/events*": sse(),
    },
  });
}

test("a follow-up the Coordinator wrote is one line with its origin, while owner messages carry none", async () => {
  const app = await start("macos");
  await app.waitFor("started-task-t-oar");

  await app.press("started-task-t-oar");
  await app.waitFor("task-thread-tab-t-oar");
  await app.waitFor("已补充失败重登测试，全部通过。");

  expect(app.count("task-origin-link")).toBe(1);
  expect(app.count("coordinator-message-origin")).toBe(0);
  expect(app.texts().some((line) => line.startsWith("来自 Coordinator · Coordinator 转达"))).toBe(true);
  await maybeShoot(app, "coordinator-message-origin-oar");

  await app.press("started-task-t-legacy");
  await app.waitFor("task-thread-tab-t-legacy");
  await app.waitFor("已确认桌面与移动端共用组件。");

  expect(app.count("task-origin-link")).toBe(1);
  expect(app.count("coordinator-message-origin")).toBe(1);
  await maybeShoot(app, "coordinator-message-origin-legacy");
});

test("a task without a session draws its tool calls and formatted replies in the worker's list", async () => {
  const app = await start("macos", richTimelineFixture.coordinatorMessages);
  await app.waitFor("started-task-t-legacy");
  await app.press("started-task-t-legacy");
  await app.waitFor("task-thread-tab-t-legacy");
  await app.waitFor("text:Queued steer bar and AskUserQuestion approval card are active in the Worker timeline.");
  expect(app.count("trace-turn")).toBeGreaterThan(0);
  expect(app.shows("Audit complete across Coordinator and Worker timeline surfaces.")).toBe(true);
});
