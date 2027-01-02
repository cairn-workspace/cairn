import { expect, test } from "nsh/test";
import { assertZeroLayoutShift, captureLayoutSnapshot } from "../assert-layout-stability";
import { open } from "../open-app";

const said = (id: string, content: string) => ({ id, role: "assistant", content, createdAt: "2026-12-22T09:00:00.000Z" });
const page = (id: string) => `看这个：\n\n![${id}.html](attachment:t/${id}.html)`;

const start = async (messages: unknown[], pages: Record<string, unknown> = {}) => {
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
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
          coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": { status: 200, body: { messages } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      ...pages,
    },
  });
  await app.waitFor("composer-input");
  return app;
};

const PAGE = { status: 200, headers: { "content-type": "text/html" }, body: "<h1>ok</h1>" };

test("a reply shows its page, and the page opens large", async () => {
  const app = await start([said("m1", page("old")), said("m2", page("new"))], { "GET *api/attachments/*": PAGE });
  await app.waitFor("page-block-new");
  await app.waitFor("id:page-block-new >> page-block-view");
  expect(app.layout("page-block-new")!.height).toBeLessThanOrEqual(400);
  await app.press("id:page-block-new >> page-block-picture");
  await app.waitFor("sandbox-webview");
  await app.waitFor("stage-portal-root");
});

test("several pages of one reply are file rows", async () => {
  const app = await start([said("m1", `${page("a")}\n\n${page("b")}`)], { "GET *api/attachments/*": PAGE });
  await app.waitFor("reply-file-a");
  expect(app.shows("reply-file-b")).toBe(true);
  expect(app.shows("page-card-picture")).toBe(false);
});

test("a page that cannot be loaded says so and can be tried again", async () => {
  const app = await start([said("m1", page("gone"))], { "GET *api/attachments/*": { status: 404, body: "" } });
  await app.waitFor("page-block-error");
  await app.waitFor("重试");
  expect(app.shows("page-block-gone")).toBe(false);
  const around = { siblingTestIds: ["composer-input", "page-block-error"] };
  const failed = captureLayoutSnapshot(app, around);
  await app.press("重试");
  await app.wait(400);
  await app.waitFor("page-block-error");
  await app.wait(400);
  assertZeroLayoutShift(failed, captureLayoutSnapshot(app, around));
});

test("a diagram is drawn and opens on the right, one that cannot be drawn shows its source", async () => {
  const app = await start([said("m1", "```mermaid\nflowchart LR\n A --> B\n```\n\n```mermaid\nnope\n```")]);
  await app.waitFor("diagram-block");
  await app.waitFor("text:nope");
  await app.press("diagram-open");
  await app.waitFor("sandbox-webview");
});

test("every action of the open conversation in the palette does what it says", async () => {
  const app = await start([said("m1", "第一条"), said("m2", "**第二条**\n\n```mermaid\nflowchart LR\n A --> B\n```")]);
  const picked: string[] = [];
  app.onPick((request) => {
    picked.push(request.kind);
    return null;
  });
  const run = async (action: string) => {
    await app.keyboard.press("mod+k");
    await app.type("搜索内容", action.replace("…", ""));
    await app.waitFor(action);
    await app.press(action);
  };
  await app.waitFor("diagram-block");
  await run("复制最新回复");
  await app.waitUntil(() => (app.clipboard() ?? "").startsWith("**第二条**"));
  await run("复制整段对话");
  await app.waitUntil(() => (app.clipboard() ?? "").includes("第一条"));
  await app.press("diagram-copy");
  await app.waitUntil(() => app.clipboard() === "flowchart LR\n A --> B");
  await run("添加文件…");
  await app.waitUntil(() => picked.length === 1);
  await run("在对话中查找…");
  await app.waitFor("find-input");
  await run("查看用量");
  await app.waitFor("usage-refresh");
});

test("a widget is drawn inside the reply, copies its HTML and opens on the right", async () => {
  const app = await start([said("m1", "```widget 一天的行程\n<p>09:00</p>\n```")]);
  await app.waitFor("widget-block");
  expect(app.texts().join(" ")).not.toContain("<p>");
  await app.press("widget-copy");
  await app.waitUntil(() => app.clipboard() === "<p>09:00</p>");
  await app.press("widget-open");
  await app.waitFor("sandbox-webview");
});

test("a code block copies its code, in a reply and beside a component", async () => {
  const app = await start([said("m1", "两条命令：\n\n```bash\npnpm deploy --prod\n```\n\n<Card title=\"说明\">\n\n```bash\npnpm deploy --rollback\n```\n\n</Card>")]);
  await app.waitFor("pnpm deploy --prod");
  await app.press("label:复制 >> nth=0");
  await app.waitUntil(() => app.clipboard() === "pnpm deploy --prod");
  await app.press("label:复制 >> nth=1");
  await app.waitUntil(() => app.clipboard() === "pnpm deploy --rollback");
});
