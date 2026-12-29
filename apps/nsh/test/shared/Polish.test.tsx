import { expect, test } from "nsh/test";
import { formatMessageTime } from "../../src/lib/format";
import { open } from "../open-app";
import type { RichNodeJSON } from "nsh/base";
import { composerDocText } from "../../src/lib/composer-doc";
import { fitImage } from "../../src/lib/image-layout";
import { machineSurfaces } from "../../src/lib/machine-surfaces";
import { splitMessageAttachments, splitQuote } from "../../src/lib/message-attachments";
import { outsideToolLabel, usageSummary } from "../../src/lib/usage-model";

const WIDE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAABCAYAAAD5PA/NAAAADklEQVR42mP8z8DwHwMSAAwCAgCNiQIGAAAAAElFTkSuQmCC";

const machine = (id: string, name: string, desktop: { ready: boolean; reason?: string }) => ({
  id, name, displayName: name, online: true, vendors: [], capabilities: { osPlatform: "darwin", desktop },
});

const BOOT = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
  machines: [machine("m1", "Mac mini", { ready: true }), machine("m2", "Air", { ready: false, reason: "needs-permission" })],
  todos: [
    { id: "t1", title: "第一件事", projectId: "p1", section: "needs_input", phase: "waiting", seqNum: 1 },
    { id: "t2", title: "第二件事", projectId: "p1", section: "needs_input", phase: "waiting", seqNum: 2 },
  ],
  chiefThreads: [{ id: "thread-p1", projectId: "p1" }],
  coordinatorChief: { threadId: "coord-1", chief: { conversationId: "coord-1" } },
};

const start = (network: Record<string, unknown> = {}, messages: unknown[] = []) =>
  open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: BOOT },
      "GET *api/conversations/*": { status: 200, body: { messages } },
      ...network,
    } as never,
  });

const text = (value: string) => ({ type: "paragraph", content: [{ type: "text", text: value }] });
const list = (type: string, ...items: RichNodeJSON[][]): RichNodeJSON => ({ type, content: items.map((content) => ({ type: "listItem", content })) });

test("typing 1. and a space starts a list, Shift+Enter continues it and Backspace on the empty item leaves it", async () => {
  const sent: string[] = [];
  const app = await start({
    "POST *": (request: { body?: string | null }) => {
      sent.push(String(request.body ?? ""));
      return { status: 200, body: {} };
    },
  });
  await app.waitFor("composer-input");
  await app.type("composer-input", "1.");
  expect(app.value("composer-input")).toBe("1.");
  await app.type("composer-input", " ");
  expect(app.value("composer-input")).toBe("");
  expect(app.texts()).toContain("1.");
  await app.type("composer-input", "第一");
  await app.keyboard.press("shift+enter");
  expect(app.texts()).toContain("2.");
  await app.type("composer-input", "x");
  await app.keyboard.press("backspace");
  expect(app.texts()).toContain("2.");
  await app.keyboard.press("backspace");
  expect(app.texts().includes("2.")).toBe(false);
  await app.type("composer-input", "正文 a_b*c");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.some((body) => body.includes("第一")));
  expect(sent.join("")).toContain("1. 第一\\n\\n正文 a_b*c");
  await app.waitUntil(() => app.value("composer-input") === "");
});

test("the composer sends its lists as Markdown and everything else exactly as typed", () => {
  expect(composerDocText({ type: "doc", content: [text("a_b *c*"), text("# 不是标题")] })).toBe("a_b *c*\n# 不是标题");
  expect(composerDocText({ type: "doc", content: [text("要做："), list("orderedList", [text("一")], [text("二"), list("bulletList", [text("细节")])]), text("完")] })).toBe(
    "要做：\n1. 一\n2. 二\n   - 细节\n\n完",
  );
});

test("the model button reads name then effort with no dot, and keeps both when the window is narrow", async () => {
  const app = await start();
  await app.waitFor("model-picker-trigger");
  const inButton = () => app.texts().filter((t) => t === "·").length;
  expect(inButton()).toBe(0);
  const width = app.layout("model-picker-trigger")!.width;
  await app.press("right-toggle-btn");
  await app.setViewport(920, 600);
  expect(app.layout("model-picker-trigger")!.width).toBe(width);
});

test("dragging a right tab onto another one reorders them", async () => {
  const app = await start();
  await app.waitFor("right-toggle-btn");
  await app.press("right-toggle-btn");
  await app.keyboard.press("alt+shift+mod+o");
  await app.keyboard.press("alt+shift+mod+m");
  await app.wait(250);
  const x = (kind: string) => app.layout(`right-pill-${kind}`)!.x;
  expect(x("tasks") < x("outputs") && x("outputs") < x("memory")).toBe(true);
  const held = app.layout("right-pill-memory")!;
  await app.drag("right-pill-memory", { x: x("tasks") + 6 - (held.x + held.width / 2) });
  expect(x("memory") < x("tasks") && x("tasks") < x("outputs")).toBe(true);
});

test("a task row's highlight stays clear of the tree line and of the row beside it", async () => {
  const app = await start();
  await app.waitFor("right-toggle-btn");
  await app.press("right-toggle-btn");
  const first = app.layout("task-row-t1")!;
  const second = app.layout("task-row-t2")!;
  const [upper, lower] = first.y < second.y ? [first, second] : [second, first];
  expect(lower.y - (upper.y + upper.height) >= 2).toBe(true);
});

test("a picture keeps its own shape, asks for the original and opens full size; Escape closes it", async () => {
  const asked: string[] = [];
  const app = await start(
    {
      "GET *api/attachments/shot1*": (request: { url: string }) => {
        asked.push(request.url);
        return { status: 200, headers: { "content-type": "image/png" }, body: WIDE_PNG };
      },
    },
    [{ id: "u1", role: "user", content: "看图\n\n![shot.png](attachment:team-demo/shot1.png)\n\n![方案.pdf](attachment:team-demo/doc1.pdf)" }],
  );
  await app.waitFor("message-image-shot1");
  await app.waitUntil(() => asked.length > 0);
  expect(asked[0]!.includes("w=960")).toBe(false);
  await app.waitFor("方案.pdf");
  expect(app.shows("reply-file-doc1")).toBe(true);
  await app.press("message-image-shot1");
  await app.waitFor("media-viewer");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("media-viewer"));
});

const FIVE = ["a1.png", "b1.md", "c1.html", "d1.png", "e1.mp4"];
const SENT = { id: "u1", role: "user", createdAt: new Date(2026, 11, 21, 9, 5).getTime(), content: `看看\n\n${FIVE.map((f) => `![${f}](attachment:team-demo/${f})`).join("\n")}` };
const FILES = { "GET *api/attachments/*": { status: 200, headers: { "content-type": "image/png" }, body: WIDE_PNG } };

test("several sent files fan out as three cards and open into a grid of all of them", async () => {
  const app = await start(FILES, [SENT]);
  await app.waitFor("attachment-fan");
  expect(["message-image-a1", "reply-file-b1", "reply-file-c1"].every((id) => app.shows(id))).toBe(true);
  expect(app.shows("attachment-grid")).toBe(false);
  await app.press("attachment-stack-toggle");
  await app.waitFor("attachment-grid");
  expect(["message-image-a1", "reply-file-b1", "reply-file-c1", "message-image-d1", "reply-file-e1"].every((id) => app.shows(id))).toBe(true);
  expect(app.layout("reply-file-c1")!.y < app.layout("reply-file-e1")!.y).toBe(true);
  await app.press("attachment-stack-toggle");
  await app.waitFor("attachment-fan");
});

test("a sent message offers its time and a copy without the attachment tokens", async () => {
  const app = await start(FILES, [SENT]);
  await app.waitFor("copy-message");
  await app.waitFor(`text:${formatMessageTime(SENT.createdAt)}`);
  await app.press("copy-message");
  await app.waitUntil(() => app.clipboard() === "看看");
});

test("a video plays in the viewer, beside the pictures sent with it; space closes it", async () => {
  const app = await start(FILES, [SENT]);
  await app.waitFor("attachment-stack-toggle");
  await app.press("attachment-stack-toggle");
  await app.waitFor("reply-file-e1");
  await app.press("reply-file-e1");
  await app.waitFor("viewer-video");
  await app.press("media-viewer-right");
  await app.waitUntil(() => app.shows("media-viewer") && !app.shows("viewer-video"));
  await app.keyboard.press("space");
  await app.waitUntil(() => !app.shows("media-viewer"));
});

test("files waiting to be sent sit inside the composer with their type, and each can be removed", async () => {
  let n = 0;
  const app = await start({
    ...FILES,
    "POST *api/uploads/grant": () => {
      n += 1;
      return { status: 200, body: { uploadUrl: "/up", grant: "g", key: `team-demo/x${n}.bin`, attachmentId: `x${n}` } };
    },
    "POST *up/upload": { status: 200, body: {} },
  });
  await app.waitFor("composer-input");
  app.onPick(() => [{ name: "笔记.md", data: new Uint8Array([104]) }, { name: "演示.mp4", data: new Uint8Array([104]) }]);
  await app.press("composer-plus-btn");
  await app.press("文件");
  await app.waitFor("text:MP4");
  const bar = app.layout("composer-bar")!;
  const row = app.layout("pending-attachments")!;
  expect(row.y >= bar.y && row.y + row.height <= bar.y + bar.height).toBe(true);
  expect(app.texts().includes("Markdown")).toBe(true);
  await app.press("移除 笔记.md");
  await app.waitUntil(() => !app.texts().includes("笔记.md"));
  expect(app.texts().includes("演示.mp4")).toBe(true);
});

test("a task the Coordinator dispatched shows as a row in its conversation", async () => {
  const call = { id: "dispatch-w1", name: "dispatch_task", arguments: { title: "修复登录" }, result: { id: "t1" }, startedAt: 1000, endedAt: 4000 };
  const app = await start({}, [
    { id: "u1", role: "user", content: "去修登录" },
    { id: "dispatch-call-w1", role: "assistant", content: { kind: "toolcall", call } },
  ]);
  await app.waitFor("started-task-t1");
  expect(app.shows("chief-work-group")).toBe(false);
  expect(app.count("assistant-bubble")).toBe(0);
});

test("a quoted question shows the quote beside a bar, without the Markdown sign", async () => {
  const app = await start({}, [{ id: "u1", role: "user", content: "> 本机终端\n\n这是什么" }]);
  await app.waitFor("这是什么");
  expect(app.shows("quote-block")).toBe(true);
  expect(app.texts()).toContain("本机终端");
  expect(app.texts().some((t) => t.startsWith(">"))).toBe(false);
});

test("computers list each machine once with what it can open, and why not when it cannot", async () => {
  const app = await start({
    "GET *api/computers*": {
      status: 200,
      body: {
        computers: [
          { id: "d1", kind: "desktop", state: "running", machine: { id: "m1", name: "Mac mini", online: true } },
          { id: "d2", kind: "desktop", state: "running", machine: { id: "m2", name: "Air", online: true } },
        ],
      },
    },
  });
  await app.waitFor("right-toggle-btn");
  await app.keyboard.press("alt+shift+mod+c");
  await app.waitFor("screen-d1");
  expect(app.count("computer-machine-m1")).toBe(1);
  expect(app.texts()).toContain("等待系统授权");
  expect(app.shows("machine-terminal-m2")).toBe(true);
});

test("a project conversation has no branch badge", async () => {
  const app = await start();
  await app.waitFor("project-open-p1");
  await app.press("project-open-p1");
  await app.waitFor("composer-input");
  expect(app.texts().includes("main")).toBe(false);
});

test("a search field clears with its button", async () => {
  const app = await start();
  await app.waitFor("right-toggle-btn");
  await app.keyboard.press("alt+shift+mod+m");
  await app.type("memory-search", "没有这条");
  await app.press("memory-search-clear");
  expect(app.value("memory-search")).toBe("");
});

test("pictures scale down whole and never up", () => {
  expect(fitImage({ width: 2000, height: 1000 }, { width: 420, height: 320 })).toEqual({ width: 420, height: 210 });
  expect(fitImage({ width: 40, height: 30 }, { width: 420, height: 320 })).toEqual({ width: 40, height: 30 });
});

test("messages split into text, attachments in the order sent, and quote", () => {
  const parts = splitMessageAttachments("看\n\n![a.png](attachment:t/a1.png)\n![b.html](attachment:t/b1.html)");
  expect(parts.text).toBe("看");
  expect(parts.attachments.map((a) => [a.kind, a.attachmentId])).toEqual([["image", "a1"], ["file", "b1"]]);
  expect(splitQuote("> 甲\n> 乙\n\n问")).toEqual({ quote: "甲\n乙", body: "问" });
  expect(splitQuote("没有引用")).toEqual({ quote: null, body: "没有引用" });
});

test("usage outside Cairn counts in the totals and splits by computer", () => {
  const day = { coordinator: 0, tasks: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, todos: [], cost: null };
  const summary = usageSummary(
    [
      { ...day, date: "2026-12-20", coordinator: 10, tasks: 20, outside: 10, models: { "anthropic:claude-opus-5-5": 40 }, projects: { p1: 30 }, machines: { m1: 10 } },
      { ...day, date: "2026-12-21", outside: 5, models: { "gpt-6.3-astra": 5 }, projects: { "folder:": 5 }, machines: { m1: 1, m2: 4 } },
    ],
    { models: [{ key: "gpt-6.3-astra", name: "gpt-6.3-astra", provider: "" }], today: "2026-12-21" },
  );
  expect([summary.total, summary.outside, summary.usedDays]).toEqual([45, 15, 2]);
  expect(summary.machines).toEqual([{ id: "m1", tokens: 11 }, { id: "m2", tokens: 4 }]);
  expect(summary.models.map((m) => m.name)).toEqual(["Claude Opus 5.5", "GPT-6.3 Astra"]);
  expect(summary.projects.map((p) => p.name)).toContain("未归属目录");
});

test("an offline machine offers nothing to open", () => {
  expect(machineSurfaces({ id: "m", name: "M", online: false } as never, [])).toEqual([]);
});

test("outside usage attributes same model id to distinct source providers", () => {
  const day = { coordinator: 0, tasks: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, todos: [], cost: null };
  const summary = usageSummary(
    [
      {
        ...day,
        date: "2026-12-21",
        outside: 1100,
        models: {
          "claude:claude-opus-5-5": 300,
          "antigravity:claude-opus-5-5": 500,
          "opencode-go:deepseek-v4.1-flash": 200,
          "opencode:hungerg-free": 100,
        },
        projects: { "folder:app": 1100 },
        machines: { m1: 1100 },
      },
    ],
    {
      models: [
        { key: "claude:claude-opus-5-5", name: "claude-opus-5-5", provider: "claude" },
        { key: "antigravity:claude-opus-5-5", name: "claude-opus-5-5", provider: "antigravity" },
        { key: "opencode-go:deepseek-v4.1-flash", name: "deepseek-v4.1-flash", provider: "opencode-go" },
        { key: "opencode:hungerg-free", name: "hungerg-free", provider: "opencode" },
      ],
      today: "2026-12-21",
    },
  );
  expect(summary.providers).toEqual([
    { provider: "antigravity", label: "Antigravity", tokens: 500 },
    { provider: "claude", label: "Claude", tokens: 300 },
    { provider: "opencode-go", label: "OpenCode Go", tokens: 200 },
    { provider: "opencode", label: "OpenCode", tokens: 100 },
  ]);
});

test("usage outside breakdown surfaces tools, thinking, 5m/1h cache split and reported cost", () => {
  const day = { coordinator: 0, tasks: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, models: {}, projects: {}, machines: {}, todos: [], cost: null };
  const summary = usageSummary([
    { ...day, date: "2026-12-20", outside: 1000, input: 600, output: 400, cost: 1.5, tools: { claude: 600, opencode: 400 }, thinking: 120, cacheWrite5m: 30, cacheWrite1h: 70 },
    { ...day, date: "2026-12-21", outside: 500, input: 300, output: 200, cost: 0.5, tools: { claude: 500 }, thinking: 30 },
  ], { today: "2026-12-21" });
  expect(summary.tools).toEqual([{ id: "claude", tokens: 1100 }, { id: "opencode", tokens: 400 }]);
  expect(summary.thinking).toBe(150);
  expect(summary.cacheWrite5m).toBe(30);
  expect(summary.cacheWrite1h).toBe(70);
  expect(summary.cost).toBe(2);
  expect(summary.costCoverage).toBe("full");
  expect(outsideToolLabel("claude")).toBe("Claude Code");
  expect(outsideToolLabel("antigravity-acp")).toBe("Antigravity (ACP)");
  expect(outsideToolLabel("codebuddy")).toBe("CodeBuddy");
});
