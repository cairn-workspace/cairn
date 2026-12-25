import { expect, test, type StubResponse } from "nsh/test";
import { open } from "./test/open-app";

async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      !msg.includes("real platform") &&
      !msg.includes("headless") &&
      !msg.includes("draws nothing") &&
      !msg.includes("unsupported")
    ) {
      throw err;
    }
  }
}

const say = (id: string, role: string, content: unknown, at: number) => ({ id, role, content, createdAt: at });
const made = (id: string, todoId: string, at: number) =>
  say(id, "assistant", { kind: "toolcall", call: { id, name: "dispatch_task", arguments: { title: id }, result: { id: todoId }, startedAt: at - 1, endedAt: at } }, at);
const rec = (sessionId: string, globalSeq: number, kind: string, payload: Record<string, unknown>) => ({
  sessionId, runEpoch: 1, oarSeq: globalSeq, globalSeq, at: 1000 * globalSeq, kind, payload,
});
const bash = (sessionId: string, seq: number, command: string) =>
  rec(sessionId, seq, "tool", { tool: "bash", callId: `c${seq}`, stage: "started", input: { command } });
const page = (...records: ReturnType<typeof rec>[]): StubResponse => ({
  status: 200, body: { records, summary: {}, latestGlobalSeq: records.at(-1)?.globalSeq ?? 0 },
});
const sse: StubResponse = {
  status: 200, headers: { "content-type": "text/event-stream" }, body: ": open\n\n", parts: [], open: true,
};

const MACHINES = [
  {
    id: "m-mac",
    name: "Studio Mac",
    online: true,
    running: [{ id: "r1" }, { id: "r2" }],
    capabilities: { osPlatform: "darwin", arch: "arm64", accounts: {} },
  },
  {
    id: "m-linux",
    name: "Build Box",
    online: true,
    running: [{ id: "r3" }],
    capabilities: { osPlatform: "linux", arch: "x64", accounts: {} },
  },
  {
    id: "m-old",
    name: "Mini Archive",
    online: false,
    running: [],
    capabilities: { osPlatform: "darwin", arch: "arm64", accounts: {} },
  },
  {
    id: "m-ios",
    name: "iPhone 16 Pro",
    online: true,
    capabilities: {
      osPlatform: "ios",
      deviceKind: "phone",
      osVersion: "18.2",
      model: "iPhone 16 Pro",
      mobile: { platform: "ios", kind: "physical", udid: "00008140-0012", osVersion: "18.2" },
    },
  },
];

const TODOS = [
  { id: "t1", title: "修复登录重定向", projectId: "p1", section: "working", phase: "building", seqNum: 101, oarSessionId: "oar-t1", execution: { runtime: "claude", modelId: "claude-sonnet-4-5" } },
  { id: "t2", title: "优化用量汇总缓存", projectId: "p1", section: "working", phase: "building", seqNum: 102, oarSessionId: "oar-t2", execution: { runtime: "codex", modelId: "gpt-5" } },
  { id: "t3", title: "补齐设备面板单测", projectId: "p1", section: "working", phase: "building", seqNum: 103, oarSessionId: "oar-t3", execution: { runtime: "gemini", modelId: "gemini-2.5-pro" } },
  { id: "t4", title: "更新打包脚本", projectId: "p1", section: "working", phase: "building", seqNum: 104, oarSessionId: "oar-t4", execution: { runtime: "opencode", modelId: "claude-sonnet-4-5" } },
  { id: "t5", title: "合并发布说明", projectId: "p1", section: "needs_input", phase: "waiting_merge", hasChanges: true, seqNum: 105, oarSessionId: "oar-t5", execution: { runtime: "claude" } },
  { id: "t6", title: "清理过期分支", projectId: "p1", section: "resolved", phase: "done", seqNum: 106, oarSessionId: "oar-t6", execution: { runtime: "codex" } },
];

const MESSAGES = [
  say("u1", "user", "并行推进这四个任务，注意保持界面简洁", 1735092000000),
  say("a1", "assistant", "已拆分为多个任务并行执行，完成后会统一汇报。", 1735092060000),
  made("d1", "t1", 1735092061000),
  made("d2", "t2", 1735092062000),
  made("d3", "t3", 1735092063000),
  made("d4", "t4", 1735092064000),
  made("d5", "t5", 1735092065000),
  made("d6", "t6", 1735092066000),
];

function recentDays() {
  const days = [];
  const base = Date.now();
  for (let i = 13; i >= 0; i--) {
    const dt = new Date(base - i * 86_400_000).toISOString().slice(0, 10);
    const coordinator = 120_000 + i * 18_500;
    const tasks = 480_000 + ((i * 73_000) % 340_000);
    const outside = 95_000 + ((i * 41_000) % 180_000);
    days.push({
      date: dt,
      coordinator,
      tasks,
      outside,
      input: Math.round((coordinator + tasks + outside) * 0.45),
      output: Math.round((coordinator + tasks + outside) * 0.15),
      cacheRead: Math.round((coordinator + tasks + outside) * 0.32),
      cacheWrite: Math.round((coordinator + tasks + outside) * 0.08),
      models: { "claude-sonnet-4-5": tasks, "gpt-5": coordinator + outside },
      projects: { p1: coordinator + tasks, outside },
      machines: { "m-mac": outside },
      todos: ["t1", "t2"],
      cost: 1.42 + (i % 5) * 0.37,
    });
  }
  return days;
}

const openDemo = () =>
  open("./App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
          todos: TODOS,
          machines: MACHINES,
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages: MESSAGES } },
      "GET *api/oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *api/oar/sessions/oar-t1/records*": page(bash("oar-t1", 1, "pnpm test auth")),
      "GET *api/oar/sessions/oar-t2/records*": page(bash("oar-t2", 1, "cargo check -p cairn-daemon")),
      "GET *api/oar/sessions/oar-t3/records*": page(bash("oar-t3", 1, "nsh test DevicesUnify.test.tsx")),
      "GET *api/oar/sessions/oar-t4/records*": page(bash("oar-t4", 1, "node scripts/release/check.mjs")),
      "GET *api/oar/sessions/*/records*": page(),
      "GET *api/oar/sessions/*/events*": sse,
      "GET *api/computers*": {
        status: 200,
        body: {
          computers: [
            { id: "d-mac", kind: "desktop", state: "running", machine: { id: "m-mac", name: "Studio Mac", online: true } },
            { id: "d-linux", kind: "desktop", state: "running", machine: { id: "m-linux", name: "Build Box", online: true } },
          ],
        },
      },
      "GET *api/teams/team-demo/usage/daily*": {
        status: 200,
        body: {
          days: recentDays(),
          models: [
            { key: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" },
            { key: "gpt-5", name: "GPT-5", provider: "openai" },
          ],
          projects: [{ id: "p1", name: "cairn" }],
          machines: [{ id: "m-mac", name: "Studio Mac" }],
        },
      },
      "GET *api/teams/team-demo/usage/conversations*": {
        status: 200,
        body: {
          conversations: [
            { id: "coord-1", title: "Coordinator", kind: "coordinator", tokens: 1_840_000 },
            { id: "t1", title: "修复登录重定向", kind: "task", tokens: 920_000 },
          ],
        },
      },
    },
  });

test("concurrent running tasks preserve shimmer sweep and spinning rings with monospace metadata", async () => {
  const app = await openDemo();
  await app.waitFor("started-task-t6");
  await app.waitFor("text:\u200e运行命令 pnpm test auth");
  await app.press("right-toggle-btn");
  await app.waitFor("task-row-t5");
  expect(app.count("task-ring-turning")).toBe(12);
  for (const id of ["t1", "t2", "t3", "t4"]) {
    const stateStyle = app.viewStyle(`task-state-${id}`);
    expect(stateStyle).toBeDefined();
  }
  await maybeShoot(app, "after-01-concurrent-shimmer");
  for (let i = 0; i < 18; i += 1) {
    await app.wait(90);
    await maybeShoot(app, `shimmer-f-${String(i).padStart(2, "0")}`);
  }

  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("computers-machines-section");
  await app.press("computers-offline-toggle");
  await app.waitFor("computer-machine-m-old");
  await maybeShoot(app, "after-02-computers-panel");

  await app.press("sidebar-usage-btn");
  await app.waitFor("usage-total");
  await maybeShoot(app.window("settings"), "after-03-usage-section");
});
