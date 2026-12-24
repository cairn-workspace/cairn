import { expect, type StubRequest, type StubResponse, test } from "nsh/test";
import { open } from "./test/open-app";

const LONG = Array.from({ length: 100 }, (_, i) => ({
  id: `m${i}`, role: i % 2 ? "assistant" : "user", content: `第 ${i} 句\n接着说\n再说一行`, createdAt: 1_000 + i,
}));

function history(asked: string[] = [], fail = { next: false }) {
  return (req: StubRequest) => {
    const url = new URL(req.url, "https://cairn.test");
    const before = url.searchParams.get("before");
    if (before) asked.push(before);
    if (before && fail.next) {
      fail.next = false;
      return { status: 500, body: { error: "busy" } };
    }
    const end = before ? LONG.findIndex((m) => m.id === before) : LONG.length;
    const from = Math.max(0, end - Number(url.searchParams.get("limit")));
    return { status: 200, body: { messages: LONG.slice(from, end), nextCursor: from > 0 ? LONG[from]!.id : null } };
  };
}

const start = (messages: ReturnType<typeof history>, more: Record<string, StubResponse | ((req: StubRequest) => StubResponse)> = {}) =>
  open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [], todos: [], machines: [],
          chiefThreads: [{ id: "coord-1", title: "Coordinator" }], coordinatorChief: { threadId: "coord-1", chief: {} },
        },
      },
      "GET *api/conversations/*": messages,
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      ...more,
    },
  });

const has = (app: Awaited<ReturnType<typeof start>>, line: string) => app.texts().some((t) => t.startsWith(`${line}\n`));

test("the reader can go back to the first message of a long conversation", async () => {
  const asked: string[] = [];
  const app = await start(history(asked));
  await app.waitUntil(() => has(app, "第 99 句"));
  expect(has(app, "第 59 句")).toBe(false);
  await app.press("load-earlier-messages");
  await app.waitUntil(() => has(app, "第 20 句"));
  await app.press("load-earlier-messages");
  await app.waitUntil(() => has(app, "第 0 句"));
  expect(asked).toEqual(["m60", "m20"]);
  expect(app.shows("load-earlier-messages")).toBe(false);
  expect(has(app, "第 99 句")).toBe(true);
});

test("when earlier messages cannot be read it says so, and the button still works", async () => {
  const app = await start(history([], { next: true }));
  await app.waitFor("load-earlier-messages");
  await app.press("load-earlier-messages");
  await app.waitUntil(() => app.texts().some((t) => t.includes("更早的消息读取失败")));
  await app.press("load-earlier-messages");
  await app.waitUntil(() => has(app, "第 20 句"));
});

test("the message being read stays where it is while earlier ones arrive above it", async () => {
  const app = await start(history());
  await app.waitFor("load-earlier-messages");
  await app.wait(700);
  await app.scroll("conversation-scroll", -20_000);
  await app.wait(300);
  const line = "text:第 60 句\n接着说\n再说一行";
  const before = app.layout(line)!.y;
  await app.press("load-earlier-messages");
  await app.waitUntil(() => has(app, "第 20 句"));
  await app.wait(700);
  expect(Math.abs(app.layout(line)!.y - before)).toBeLessThan(60);
});

const HIT = { id: "m4", threadId: "coord-1", projectId: null, projectName: null, role: "user", snippet: "第 4 句 接着说 再说一行", createdAt: 1_004 };

async function searching(reply: { status: number; body: unknown }) {
  const queries: string[] = [];
  const app = await start(history(), {
    "GET *api/search*": (req) => {
      queries.push(new URL(req.url, "https://cairn.test").searchParams.get("q") ?? "");
      return reply;
    },
  });
  await app.waitFor("load-earlier-messages");
  await app.keyboard.press("mod+k");
  await app.waitFor("search-palette-overlay");
  return { app, queries };
}

test("search finds words said long ago, and opening the hit goes back to that message", async () => {
  const { app, queries } = await searching({ status: 200, body: { todos: [], projects: [], messages: [HIT] } });
  await app.type("搜索内容", "第 4 句");
  await app.waitUntil(() => app.texts().some((t) => t.includes(HIT.snippet)));
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("search-palette-overlay"));
  await app.waitFor("find-bar");
  await app.wait(900);
  expect(queries).toEqual(["第 4 句"]);
  expect(app.value("find-input")).toBe("第 4 句");
  expect(app.shows("text:1/11") || app.shows("text:1/1")).toBe(true);
  expect(app.shows("scroll-to-latest")).toBe(true);
});

test("message search that fails says so, and one without hits says there are none", async () => {
  const failed = await searching({ status: 500, body: { error: "busy" } });
  await failed.app.type("搜索内容", "不存在的话");
  await failed.app.waitFor("text:消息搜索失败，请重试");
  const empty = await searching({ status: 200, body: { todos: [], projects: [] } });
  await empty.app.type("搜索内容", "不存在的话");
  await empty.app.waitFor("text:没有匹配的结果");
});
