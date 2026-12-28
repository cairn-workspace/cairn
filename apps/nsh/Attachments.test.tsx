import { writeFile } from "fs/promises";
import { homedir } from "os";
import { expect, type OpenOptions, test } from "nsh/test";
import manifest from "./nsh.json";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

type Network = Exclude<OpenOptions["network"], undefined | string>;

const NOW = 1_766_480_000_000;
const PICKED = ["report-q4.pdf", "landing-preview.html", "metrics.csv", "bundle.zip", "session-store.ts"];

const start = (extra: Network = {}, messages: unknown[] = [], records: unknown[] = [], activeRun: unknown = null) => {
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
    "GET *conversations/chief-1/messages*": () => ({ status: 200, body: { messages, records, activeRun } }),
    ...extra,
  };
  return open("./App.tsx", { platform: "macos", width: 1280, height: 820, storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" }, network });
};

async function maybeShoot(app: Awaited<ReturnType<typeof start>>, name: string) {
  const path = `dist/nsh-screenshots/${name}.png`;
  if (process.env.NSH_SHOT_DIR || process.env.CAIRN_SHOT_DIR) {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
    return;
  }
  try {
    const picture = await app.screenshot(path);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch {
  }
}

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

test("suggested replies and marked highlight stay visible with trailing thread-report, account-switched notice, and same-step settling, and hide chips when a newer step runs", async () => {
  const rows = [
    { id: "u1", role: "user", content: "帮我查一下", createdAt: NOW },
    { id: "chief-msg-s1", role: "assistant", content: "结论已经整理好了。<mark>要不要同时查一下？</mark>", createdAt: NOW + 1 },
    { id: "quick-replies-s1", role: "system", content: JSON.stringify({ kind: "quick_replies", stepId: "s1", replies: ["同时查一下", "先不用"] }), createdAt: NOW + 2 },
    { id: "rep-1", role: "system", content: JSON.stringify({ kind: "thread-report", todoId: "todo-bg", phase: "done", seqNum: 1, title: "后台修复任务" }), createdAt: NOW + 3 },
    {
      id: "account-switched-1",
      role: "system",
      content: JSON.stringify({
        kind: "account_switched",
        machineId: "m1",
        machineName: "Mac mini",
        vendor: "antigravity",
        fromLabel: "acct-a",
        toLabel: "acct-b",
        automatic: true,
        moved: 1,
      }),
      createdAt: NOW + 4,
    },
  ];
  const sameStep = await start({}, rows, [], { phase: "chief", stepId: "s1" });
  await sameStep.waitFor("quick-reply-1");
  await new Promise((done) => setTimeout(done, 700));
  expect(sameStep.shows("marker")).toBe(true);
  expect(sameStep.shows("quick-reply-1")).toBe(true);
  await maybeShoot(sameStep, "quick-replies-same-step-visible");

  const nextStep = await start({}, rows, [], { phase: "chief", stepId: "s2" });
  await nextStep.waitFor("marker");
  await new Promise((done) => setTimeout(done, 700));
  expect(nextStep.shows("marker")).toBe(true);
  expect(nextStep.shows("quick-reply-1")).toBe(false);
  await maybeShoot(nextStep, "quick-replies-next-step-hidden");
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

test("a dropped file waits in the message box, a folder and a closed place say why not", async () => {
  await writeFile(`${homedir()}/dropped-notes.md`, "hi");
  const app = await start(uploads());
  await app.waitFor("composer-input");
  await app.dropFiles("conversation-pane", [`file://${homedir()}/dropped-notes.md`]);
  await app.waitFor("text:Markdown");
  expect(app.count("file-tile")).toBe(1);

  await app.dropFiles("conversation-pane", [`file://${homedir()}`]);
  await app.waitUntil(() => app.texts().join(" ").includes("是文件夹，请拖入里面的文件"));

  await app.dropFiles("conversation-pane", ["file:///nowhere/hosts"]);
  await app.waitUntil(() => app.texts().join(" ").includes("Cairn 读不到 hosts 所在的位置，请先移到个人文件夹"));
  expect(app.count("file-tile")).toBe(1);
});

test("a screenshot dragged from its corner and a file on another disk can be read", () => {
  const read = manifest.capabilities.fs.read;
  expect(read.includes("/private/var/folders")).toBe(true);
  expect(read.includes("/var/folders")).toBe(true);
  expect(read.includes("/Volumes")).toBe(true);
});

test("files added together all show at once, and a failed one is never left behind by sending", async () => {
  await writeFile(`${homedir()}/first.md`, "1");
  await writeFile(`${homedir()}/second.csv`, "2");
  const sent: string[] = [];
  const app = await start({
    ...uploads(),
    "POST *up/upload": { status: 500, body: { error: "disk full" }, delay: 1500 },
    "POST *conversations/chief-1/messages*": (request) => {
      sent.push(String(request.body));
      return { status: 200, body: { ok: true } };
    },
  });
  await app.waitFor("composer-input");
  await app.dropFiles("conversation-pane", [`file://${homedir()}/first.md`, `file://${homedir()}/second.csv`]);
  await app.waitUntil(() => app.count("file-tile") === 2);
  expect(app.texts().filter((text) => text === "上传中…").length).toBe(2);
  await app.waitUntil(() => app.texts().filter((text) => text === "上传失败，点按重试").length === 2);
  expect(app.texts().join(" ").includes("附件上传失败")).toBe(false);
  await app.type("composer-input", "看看这两份");
  await app.press("composer-send-btn");
  await app.waitUntil(() => app.texts().join(" ").includes("有文件没传上去，重试或移除后再发送"));
  expect(sent.length).toBe(0);
  expect(app.count("file-tile")).toBe(2);
});
