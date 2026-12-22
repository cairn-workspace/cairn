import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const said = (id: string, content: string) => ({ id, role: "assistant", content, createdAt: "2026-12-22T09:00:00.000Z" });
const page = (id: string) => `看这个：\n\n![${id}.html](attachment:t/${id}.html)`;

const start = async (messages: unknown[], pages: Record<string, unknown> = {}) => {
  const app = await open("./App.tsx", {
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

test("the newest page is live in its reply, an older one is a file row, and it opens on the right", async () => {
  const app = await start([said("m1", page("old")), said("m2", page("new"))], { "GET *api/attachments/*": PAGE });
  await app.waitFor("live-page-new");
  expect(app.shows("live-page-old")).toBe(false);
  expect(app.shows("reply-file-old")).toBe(true);
  await app.press("live-page-open");
  await app.waitFor("sandbox-webview");
});

test("a page that cannot be loaded falls back to its file row", async () => {
  const app = await start([said("m1", page("gone"))], { "GET *api/attachments/*": { status: 404, body: "" } });
  await app.waitFor("reply-file-gone");
  expect(app.shows("live-page-gone")).toBe(false);
});

test("a diagram is drawn and opens on the right, one that cannot be drawn shows its source", async () => {
  const app = await start([said("m1", "```mermaid\nflowchart LR\n A --> B\n```\n\n```mermaid\nnope\n```")]);
  await app.waitFor("diagram-block");
  await app.waitFor("text:nope");
  await app.press("diagram-open");
  await app.waitFor("sandbox-webview");
});
