import { expect, test } from "nsh/test";
import { open } from "../open-app";

const SIGN_IN = "https://apps.example/sign-in";

const start = async (topModels: { provider: string; modelId: string }[] = []) => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", color: "rose", githubRepo: "acme/cairn", group: "项目", baseBranch: "main" }],
          todos: [{ id: "t1", title: "修复登录后跳转丢失", projectId: "p1", seqNum: 12, phase: "running", execution: { runtime: "codex", provider: "gw", modelId: "deep-model", machineId: "m1" } }],
          machines: [{ id: "m1", name: "studio-mini", hostname: "studio-mini", online: true, capabilities: { osPlatform: "darwin", arch: "arm64", hardware: { cpuCores: 16, memoryTotalMb: 65536, diskFreeMb: 421888 } } }],
          skills: [
            { id: "s1", name: "diagnosing-bugs", description: "Diagnosis loop for hard bugs", enabled: true },
            { id: "s2", name: "docs-writer", description: "Writes docs", enabled: false },
          ],
          topModels: { models: topModels, updatedAt: 1 },
          providers: {
            providers: [
              { id: "gw", providerId: "gw", label: "Gateway", models: [{ id: "deep-model", name: "Deep" }, { id: "fast-model", name: "Fast" }] },
            ],
          },
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: "用 [diagnosing-bugs](skill:s1) 看看", createdAt: 1000 },
            { id: "u2", role: "user", content: "让 [Deep](model:gw/deep-model) 在 [studio-mini](machine:m1) 上接着做 [修复登录后跳转丢失](todo:t1)，项目是 [cairn](project:p1)，查 [Linear](app:linear)", createdAt: 2000 },
          ],
        },
      },
      "POST *api/teams/*/mcp-connectors/oauth/start": { status: 200, body: { authorizationUrl: SIGN_IN } },
      "GET *api/teams/*/mcp-connectors*": {
        status: 200,
        body: {
          connectors: [
            { id: "c1", slug: "linear", label: "Linear", transport: "http", status: "connected" },
            { id: "c2", slug: "notion", label: "Notion", transport: "http", status: "needs_auth" },
          ],
        },
      },
      "GET *api/teams/*/skills/s1/file*": { status: 200, body: { content: "# Diagnosing" } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("composer-input");
  return app;
};

test("@ lists what can be mentioned and Return puts the choice in the message", async () => {
  const app = await start();
  await app.type("composer-input", "看看@");
  await app.waitFor("composer-suggestions");
  for (const id of ["project-p1", "skill-s1", "machine-m1", "todo-t1"]) expect(app.shows(`suggest-${id}`)).toBe(true);
  await app.type("composer-input", "dia");
  await app.waitUntil(() => !app.shows("suggest-project-p1"));
  await app.keyboard.press("enter");
  await app.waitFor("composer-mention");
  expect(app.shows("composer-suggestions")).toBe(false);
});

test("the arrows move past a disabled skill and Esc keeps the text", async () => {
  const app = await start();
  await app.type("composer-input", "@d");
  await app.waitFor("suggest-skill-s2");
  await app.keyboard.press("down");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("composer-suggestions"));
  expect(app.shows("composer-mention")).toBe(false);
});

test("/ runs a command and leaves nothing behind in the composer", async () => {
  const app = await start();
  await app.type("composer-input", "/");
  await app.waitFor("suggest-command-stop");
  await app.type("composer-input", "find");
  await app.waitUntil(() => !app.shows("suggest-command-stop"));
  await app.keyboard.press("enter");
  await app.waitFor("find-input");
  expect(app.shows("composer-suggestions")).toBe(false);
});

test("/ names commands in English, explains them in Chinese, and finds them by either", async () => {
  const app = await start();
  await app.type("composer-input", "/");
  await app.waitFor("suggest-command-model");
  expect(app.texts().includes("/model")).toBe(true);
  expect(app.texts().includes("切换模型与推理强度")).toBe(true);
  expect(app.shows("suggest-skill-s1")).toBe(true);
  await app.type("composer-input", "用量");
  await app.waitUntil(() => !app.shows("suggest-command-model"));
  expect(app.shows("suggest-command-usage")).toBe(true);
});

test("an address or a path opens no list", async () => {
  const app = await start();
  await app.type("composer-input", "alex@c");
  await app.wait(100);
  expect(app.shows("composer-suggestions")).toBe(false);
  await app.type("composer-input", " /");
  await app.wait(100);
  expect(app.shows("composer-suggestions")).toBe(false);
});

test("a mention stays a chip in the sent message, and a task or project opens from it", async () => {
  const app = await start();
  await app.waitUntil(() => app.count("sent-mention") === 6);
  await app.press("open-mention-t1");
  await app.waitFor("task-thread-composer-input");
});

test("@ starts with the starred models and finds the others by name", async () => {
  const app = await start([{ provider: "gw", modelId: "deep-model" }]);
  await app.type("composer-input", "@");
  await app.waitFor("suggest-model-gw/deep-model");
  expect(app.shows("suggest-model-gw/fast-model")).toBe(false);
  await app.type("composer-input", "fas");
  await app.waitFor("suggest-model-gw/fast-model");
  await app.keyboard.press("enter");
  await app.waitFor("composer-mention");
});

test("a second / waits for its own Return", async () => {
  const app = await start();
  for (const _ of [1, 2]) {
    await app.type("composer-input", "/find");
    await app.waitFor("suggest-command-find");
    expect(app.shows("find-input")).toBe(false);
    await app.keyboard.press("enter");
    await app.waitFor("find-input");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("find-input"));
  }
});

test("a command that opens the search leaves the Return to itself", async () => {
  const app = await start();
  await app.type("composer-input", "/open");
  await app.waitFor("suggest-command-open");
  await app.keyboard.press("enter");
  await app.waitFor("search-palette-scopes");
  await app.wait(300);
  expect(app.shows("search-palette-scopes")).toBe(true);
});

test("resting on a name shows what it is, in a message and in the sidebar", async () => {
  const app = await start();
  await app.waitUntil(() => app.count("sent-mention") === 6);
  const line = app.layout("open-mention-m1")!;
  const card = async (target: string, kind: string, text: string) => {
    await app.hover(target);
    await app.waitFor(`hover-${kind}`);
    await app.waitUntil(() => app.texts().includes(text));
  };
  await card("open-mention-gw/deep-model", "model", "Gateway");
  await card("open-mention-m1", "machine", "空闲");
  for (const spec of ["macOS · arm64 · 16 核", "64 GB 内存", "硬盘余 412 GB"]) expect(app.texts()).toContain(spec);
  await card("open-mention-t1", "todo", "运行中");
  for (const fact of ["cairn", "Deep", "studio-mini"]) expect(app.texts()).toContain(fact);
  await card("open-mention-linear", "app", "已接入");
  for (const fact of ["议题、项目与迭代周期", "效率、开发"]) expect(app.texts()).toContain(fact);
  await card("open-mention-p1", "project", "acme/cairn");
  await card("open-mention-s1", "skill", "Diagnosis loop for hard bugs");
  await app.hover("open-mention-gw/deep-model");
  await app.waitFor("hover-model");
  await app.wait(300);
  expect(app.layout("open-mention-m1")).toEqual(line);
  await app.hover("nav-coordinator");
  await app.waitFor("hover-coordinator");
  for (const fact of ["能马上答的直接答，要花时间的派给 Agent，做好了来找你", "1 个在做"]) expect(app.texts()).toContain(fact);
  await card("project-open-p1", "project", "1 个任务");
  await card("worker-row-t1", "todo", "运行中");
});

test("an app that needs a sign-in opens its sign-in page from the @ list and keeps what was typed", async () => {
  const app = await start();
  await app.type("composer-input", "@");
  await app.waitFor("suggest-app-linear");
  await app.type("composer-input", "notion");
  await app.waitUntil(() => !app.shows("suggest-app-linear"));
  for (const text of ["需要重新登录", "登录"]) expect(app.texts()).toContain(text);
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.openedUrls().some((url) => url === SIGN_IN));
  expect(app.shows("composer-mention")).toBe(false);
  expect(app.shows("suggest-app-notion")).toBe(true);
});

test("the @ list starts on a row that can be mentioned, not on a sign-in", async () => {
  const app = await start();
  await app.type("composer-input", "@n");
  await app.waitFor("suggest-app-linear");
  await app.keyboard.press("enter");
  await app.waitFor("composer-mention");
  expect(app.openedUrls()).toEqual([]);
});

test("an app that needs a sign-in has its button in settings", async () => {
  const app = await start();
  await app.waitUntil(() => app.count("sent-mention") === 6);
  await app.press("open-mention-linear");
  await app.waitFor("app-login-c2");
  expect(app.shows("app-login-c1")).toBe(false);
  await app.press("app-login-c2");
  await app.waitUntil(() => app.openedUrls().some((url) => url === SIGN_IN));
});

for (const [id, section] of [
  ["s1", "skill-reader"],
  ["m1", "machine-detail-back"],
  ["gw/deep-model", "route-model"],
  ["linear", "app-row-c1"],
] as const) {
  test(`pressing the mention ${id} opens its page in settings`, async () => {
    const app = await start();
    await app.waitUntil(() => app.count("sent-mention") === 6);
    await app.press(`open-mention-${id}`);
    await app.waitFor(section);
  });
}

test("assistant markdown replies render inline mention chips inside mark tags, attach report snapshot hover, fall back for archived tasks, and TaskGroup rows hover", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", color: "rose", githubRepo: "acme/cairn", group: "项目", baseBranch: "main" }],
          todos: [
            { id: "t1", title: "修复登录超时", projectId: "p1", seqNum: 1, phase: "done", execution: { runtime: "claude", provider: "gw", modelId: "deep-model", machineId: "m1" } },
          ],
          machines: [{ id: "m1", name: "studio-mini", hostname: "studio-mini", online: true, capabilities: { osPlatform: "darwin", arch: "arm64" } }],
          providers: { providers: [{ id: "gw", providerId: "gw", label: "Gateway", models: [{ id: "deep-model", name: "Deep" }] }] },
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: "跑两个任务", createdAt: 1000 },
            { id: "d1", role: "assistant", content: { kind: "toolcall", call: { id: "d1", name: "dispatch_task", arguments: { title: "修复登录超时" }, result: { id: "t1" }, startedAt: 1100, endedAt: 1200 } }, createdAt: 1200 },
            { id: "rep-1", role: "system", content: { kind: "thread-report", todoId: "t1", phase: "done", seqNum: 1, title: "修复登录超时", line: "48 项登录测试全绿" }, createdAt: 2000 },
            { id: "rep-2", role: "system", content: { kind: "thread-report", todoId: "t-old", phase: "needs-you", seqNum: 2, title: "旧归档任务", line: "等你确认归档快照" }, createdAt: 2100 },
            { id: "sum-1", role: "assistant", content: "[修复登录超时](todo:t1) 已完成，<mark>[旧归档任务](todo:t-old) 需要你确认。</mark>", createdAt: 2200 },
          ],
        },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("open-mention-t1");
  expect(app.shows("reported-task-group")).toBe(false);
  expect(app.shows("open-mention-t-old")).toBe(true);

  await app.hover("open-mention-t1");
  await app.waitFor("hover-todo");
  await app.waitUntil(() => app.texts().includes("48 项登录测试全绿"));

  await app.hover("open-mention-t-old");
  await app.waitFor("hover-todo");
  await app.waitUntil(() => app.texts().includes("等你确认归档快照"));
  expect(app.texts()).toContain("已归档或删除");

  await app.hover("started-task-t1");
  await app.waitFor("hover-todo");
  await app.waitUntil(() => app.texts().includes("studio-mini"));
});

test("MentionChip renders live todo title instead of stale message label", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", email: "alex@example.com", locale: "zh" },
          projects: [{ id: "p1", name: "cairn", icon: "cloud", color: "rose", githubRepo: "acme/cairn", group: "项目", baseBranch: "main" }],
          todos: [{ id: "t1", title: "任务弹框支持下滑收成圆球", projectId: "p1", seqNum: 12, phase: "backlog" }],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: "看看 [在我的 HTML 中会弹出这个来自任务](todo:t1)", createdAt: 1000 },
          ],
        },
      },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("open-mention-t1");
  const text = app.texts().join(" ");
  expect(text).toContain("任务弹框支持下滑收成圆球");
  expect(text).not.toContain("在我的 HTML 中会弹出这个来自任务");
});

test("a long mention in a table cell ends inside the table", async () => {
  const app = await open("../mention-in-table-entry.tsx", { platform: "macos", width: 520, height: 400 });
  await app.waitFor("sent-mention");
  await app.waitUntil(() => app.layout("sent-mention")!.width <= 480 / 3);
  const chip = app.layout("sent-mention")!;
  expect(chip.width > 60).toBe(true);
});
