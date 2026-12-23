import { expect, type OpenOptions, test } from "nsh/test";
import { open } from "./test/open-app";

type Network = Exclude<OpenOptions["network"], undefined | string>;

const NOW = 1_766_480_000_000;
const PICKED = ["report-q4.pdf", "landing-preview.html", "metrics.csv", "bundle.zip", "session-store.ts"];

const start = (extra: Network = {}, messages: unknown[] = [], records: unknown[] = []) => {
  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen" },
        projects: [],
        todos: [],
        machines: [],
        chiefThreads: [{ id: "chief-1", projectId: null }],
        coordinatorChief: { threadId: "chief-1" },
      },
    },
    "GET *conversations/chief-1/messages*": () => ({ status: 200, body: { messages, records } }),
    ...extra,
  };
  return open("./App.tsx", { platform: "macos", width: 1280, height: 820, storage: { "cairn.onboarded.v1": "1" }, network });
};

const uploads = (fail: () => boolean = () => false): Network => {
  let n = 0;
  return {
    "POST *api/uploads/grant": () => {
      if (fail()) return { status: 500, body: { error: "disk full" } };
      n += 1;
      return { status: 200, body: { uploadUrl: "/up", grant: "g", key: `team-demo/x${n}.bin`, attachmentId: `x${n}` } };
    },
    "POST *up/upload": { status: 200, body: {} },
  };
};

const pick = async (app: Awaited<ReturnType<typeof start>>, names: readonly string[]) => {
  app.onPick(() => names.map((name) => ({ name, data: new Uint8Array([104]) })));
  await app.press("composer-plus-btn");
  await app.press("文件");
  await app.waitUntil(() => names.every((name) => app.texts().includes(name)));
};

test("a waiting file and a sent file are the same tile", async () => {
  const app = await start(uploads(), [
    { id: "u1", role: "user", content: "看看\n\n![report-sent.pdf](attachment:team-demo/a1.pdf)", createdAt: NOW },
  ]);
  await app.waitFor("composer-input");
  await pick(app, ["report-q4.pdf"]);
  expect(app.count("file-tile")).toBe(2);
});

test("the message box is as tall on the start page as in a conversation", async () => {
  const empty = await start();
  await empty.waitFor("composer-bar");
  const full = await start({}, [
    { id: "u1", role: "user", content: "你好", createdAt: NOW },
    { id: "a1", role: "assistant", content: "在的。", createdAt: NOW + 1 },
  ]);
  await full.waitFor("assistant-bubble");
  expect(empty.layout("composer-bar")!.height).toBe(full.layout("composer-bar")!.height);
});

test("a failed upload stays and one click tries it again", async () => {
  let broken = true;
  const app = await start(uploads(() => broken));
  await app.waitFor("composer-input");
  await pick(app, ["metrics.csv"]);
  await app.waitFor("text:上传失败，点按重试");
  broken = false;
  await app.press("重新上传 metrics.csv");
  await app.waitFor("text:CSV 表格");
  expect(app.texts().includes("上传失败，点按重试")).toBe(false);
});

const suggested = (after: unknown[] = []) => [
  { id: "u1", role: "user", content: "检查一下登录", createdAt: NOW },
  { id: "s1-r", role: "assistant", content: "登录已经修好，测试通过。", createdAt: NOW + 1 },
  { id: "quick-replies-s1", role: "system", content: JSON.stringify({ kind: "quick_replies", stepId: "s1", replies: ["合并并上线", "先给我看截图", "再跑一遍测试"] }), createdAt: NOW + 2 },
  ...after,
];

test("suggested replies send at once, the first also with the confirm keys", async () => {
  const sent: string[] = [];
  const send: Network = {
    "POST *conversations/chief-1/messages*": (request) => {
      sent.push(String(request.body));
      return { status: 200, body: { ok: true } };
    },
  };
  const app = await start(send, suggested());
  await app.waitFor("quick-reply-2");
  await app.press("quick-reply-2");
  await app.waitUntil(() => sent.length === 1);
  expect(sent[0]!).toContain("先给我看截图");

  const keyed = await start(send, suggested());
  await keyed.waitFor("quick-reply-1");
  await keyed.keyboard.press("mod+enter");
  await keyed.waitUntil(() => sent.length === 2);
  expect(sent[1]!).toContain("合并并上线");
});

test("suggested replies go away once the conversation has moved on", async () => {
  const app = await start({}, suggested([{ id: "u2", role: "user", content: "算了", createdAt: NOW + 3 }]));
  await app.waitFor("text:算了");
  expect(app.shows("quick-reply-1")).toBe(false);
});

test("a reply says what it used only when its time is pointed at", async () => {
  const app = await start({}, [
    { id: "u1", role: "user", content: "你好", createdAt: NOW },
    { id: "s1-r", role: "assistant", content: "在的。", createdAt: NOW + 1, tokenUsage: { input: 1200, output: 300, cacheRead: 2700, cacheWrite: 0, total: 4200 } },
  ]);
  await app.waitFor("assistant-bubble");
  expect(app.texts().join(" ").includes("4.2k")).toBe(false);
  expect(app.shows("copy-reply-usage")).toBe(true);
});
