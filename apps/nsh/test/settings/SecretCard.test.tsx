import { keyIn } from "../../src/lib/secret-card";
async function maybeShoot(target: { screenshot: (path?: string | null) => Promise<Uint8Array> }, name: string) {
  try {
    const picture = await target.screenshot(`dist/nsh-screenshots/${name}.png`);
    expect(picture.byteLength).toBeGreaterThan(1024);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("real platform") && !msg.includes("headless") && !msg.includes("draws nothing") && !msg.includes("unsupported")) throw err;
  }
}

import { expect, type OpenOptions, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const KEY = "tvly-aaaaaaaa-11111111";
const TAVILY = { name: "TAVILY_API_KEY", label: "Tavily", engine: "tavily", description: "用来联网搜索，在 app.tavily.com 领取", projectId: null };
const ACME = { name: "ACME_API_KEY", label: "ACME_API_KEY", description: "调用 Acme 的接口", projectId: "p1" };

type Answer = { decision: string; requestId: string; value?: string };

const start = (
  asked: Record<string, unknown> = TAVILY,
  server: { status?: string; check?: unknown; refuses?: boolean; fails?: boolean; later?: number; before?: string; slow?: boolean } = {},
) => {
  let status = server.status ?? "waiting";
  const card = () => ({
    kind: "request_secret",
    requestId: "secret-1",
    status,
    askedFor: [],
    ...asked,
    ...(status === "saved" ? { check: server.check ?? { ok: true, latencyMs: 312 } } : {}),
  });
  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen" },
        projects: [{ id: "p1", name: "acme-web" }],
        todos: [],
        machines: [],
        chiefThreads: [{ id: "chief-1", projectId: null }],
        coordinatorChief: { threadId: "chief-1" },
      },
    },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: {
        messages: [
          server.before
            ? { id: "m1", role: "assistant", content: server.before, createdAt: 1 }
            : { id: "m1", role: "user", content: "查一下长期记忆", createdAt: 1 },
          { id: "secret-1", role: "assistant", content: JSON.stringify(card()), createdAt: 2 },
          ...Array.from({ length: server.later ?? 0 }, (_, i) => ({
            id: `later-${i}`,
            role: i % 2 ? "assistant" : "user",
            content: `后面的第 ${i} 句话`,
            createdAt: 3 + i,
          })),
        ],
      },
    }),
    "POST *teams/team-demo/secret-requests": (request) => {
      const { decision } = JSON.parse(String(request.body)) as Answer;
      if (server.fails) return { status: 500, body: { error: "disk full" } };
      if (server.refuses) return { status: 200, body: { outcome: "rejected", error: "HTTP 401" } };
      status = decision === "save" ? "saved" : "declined";
      return { status: 200, delay: server.slow ? 300 : 0, body: { outcome: "settled", card: card() } };
    },
  };
  return open("../../App.tsx", { platform: "macos", width: 1280, height: 820, storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" }, network });
};

type App = Awaited<ReturnType<typeof start>>;
const said = (app: App) => app.texts().join(" ");
const answers = (app: App): Answer[] =>
  app
    .requests()
    .filter((r) => r.method === "POST" && r.url.endsWith("/secret-requests"))
    .map((r) => JSON.parse(String(r.body)));

test("a key is filled in where it was asked for, and the card becomes its receipt", async () => {
  const app = await start();
  await app.waitFor("secret-card-secret-1");
  await new Promise((r) => setTimeout(r, 300));
  await maybeShoot(app, "pr2-secret-card");
  expect(said(app)).toContain("Tavily 密钥");
  expect(said(app)).toContain("用来联网搜索");
  expect(said(app)).toContain("加密保存，不会发到对话里");
  expect(said(app)).not.toContain("request_secret");
  await app.type("secret-input", KEY);
  await app.press("secret-save");
  await app.waitFor("secret-receipt-secret-1");
  expect(answers(app)).toEqual([{ decision: "save", requestId: "secret-1", value: KEY }]);
  expect(said(app)).toContain("Tavily 已接通");
  expect(said(app)).toContain("312 ms");
  expect(said(app)).not.toContain(KEY);
});

test("a card stands as far from the words before it as from what follows", async () => {
  const app = await start(TAVILY, { before: "我想用 Tavily 搜，它还没有密钥。", later: 1 });
  await app.waitFor("secret-card-secret-1");
  const card = app.layout("secret-card-secret-1")!;
  const reply = app.layout("assistant-bubble")!;
  const next = app.layout("user-bubble")!;
  const above = card.y - reply.y - reply.height;
  const below = next.y - card.y - card.height;
  expect(Math.abs(above - below)).toBeLessThanOrEqual(4);
});

test("folding a card moves neither its badge nor what the save button says", async () => {
  const app = await start(TAVILY, { slow: true });
  await app.waitFor("secret-card-secret-1");
  const badge = app.layout("secret-badge")!;
  await app.type("secret-input", KEY);
  const save = app.layout("secret-save")!;
  await app.press("secret-save");
  await app.waitUntil(() => said(app).includes("正在测试"));
  expect(app.layout("secret-save")).toEqual(save);
  await app.waitFor("secret-receipt-secret-1");
  expect(app.layout("secret-badge")).toEqual(badge);
});

test("the composer stays free while a key is missing", async () => {
  const app = await start();
  await app.waitFor("secret-card-secret-1");
  expect(app.shows("composer-input")).toBe(true);
  expect(app.shows("composer-send-btn") || app.shows("composer-talk-btn")).toBe(true);
  await app.type("composer-input", "先用自带的搜索");
  await app.waitFor("composer-send-btn");
  await app.press("composer-send-btn");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && String(r.body).includes("先用自带的搜索")));
  expect(app.shows("secret-input")).toBe(true);
});

test("a refused key stays in the field with the reason", async () => {
  const app = await start(TAVILY, { refuses: true });
  await app.waitFor("secret-card-secret-1");
  await app.type("secret-input", KEY);
  await app.press("secret-save");
  await app.waitUntil(() => said(app).includes("Tavily 不认这个密钥，没有保存"));
  expect(app.shows("secret-input")).toBe(true);
  expect(app.shows("secret-receipt-secret-1")).toBe(false);
  await app.type("secret-input", "tvly-corrected-0000");
  await app.press("secret-save");
  await app.waitUntil(() => answers(app).length === 2);
  expect(answers(app)[1]?.value).toBe("tvly-corrected-0000");
});

test("a server error says why nothing was saved", async () => {
  const app = await start(TAVILY, { fails: true });
  await app.waitFor("secret-card-secret-1");
  await app.type("secret-input", KEY);
  await app.press("secret-save");
  await app.waitUntil(() => said(app).includes("没有保存：") && said(app).includes("disk full"));
});

test("declining leaves one line, from which the key can still be given", async () => {
  const app = await start();
  await app.waitFor("secret-card-secret-1");
  await app.press("secret-decline");
  await app.waitFor("secret-receipt-secret-1");
  expect(answers(app)).toEqual([{ decision: "cancel", requestId: "secret-1" }]);
  expect(said(app)).toContain("没有提供 Tavily 密钥");
  await app.press("secret-reopen");
  expect(said(app)).toContain("取消");
  expect(said(app)).not.toContain("不提供");
  await app.type("secret-input", KEY);
  await app.press("secret-save");
  await app.waitUntil(() => said(app).includes("Tavily 已接通"));
});

test("replacing a saved key can be called off without sending anything", async () => {
  const app = await start(TAVILY, { status: "saved" });
  await app.waitFor("secret-receipt-secret-1");
  await app.press("secret-reopen");
  await app.waitFor("secret-input");
  await app.press("secret-decline");
  await app.waitFor("secret-receipt-secret-1");
  expect(answers(app)).toEqual([]);
});

test("the page that hands out the key is one click away", async () => {
  const app = await start();
  await app.waitFor("secret-card-secret-1");
  await app.press("open-key-page");
  await app.waitUntil(() => app.openedUrls().length === 1);
  expect(app.openedUrls()).toEqual(["https://app.tavily.com"]);
  const unknown = await start(ACME);
  await unknown.waitFor("secret-card-secret-1");
  expect(unknown.shows("open-key-page")).toBe(false);
});

test("a key inside a sentence goes to the card and the words stay", async () => {
  const app = await start();
  await app.waitFor("secret-card-secret-1");
  await app.paste("composer-input", { text: `密钥是 ${KEY} 你试试` });
  await app.waitUntil(() => said(app).includes("已放到这里，没有发出去"));
  expect(said(app)).toContain("密钥是 你试试");
  expect(said(app)).not.toContain("tvly-");
  expect(keyIn("task-learning-2026 的进度")).toBeNull();
});

test("a key put into the message box goes to the card and is not sent", async () => {
  const typed = await start();
  await typed.waitFor("secret-card-secret-1");
  await typed.type("composer-input", KEY);
  await typed.press("composer-send-btn");
  const pasted = await start();
  await pasted.waitFor("secret-card-secret-1");
  await pasted.paste("composer-input", { text: KEY });
  for (const app of [typed, pasted]) {
    await app.waitUntil(() => said(app).includes("已放到这里，没有发出去"));
    await app.press("secret-save");
    await app.waitFor("secret-receipt-secret-1");
    expect(answers(app)[0]?.value).toBe(KEY);
    expect(app.requests().some((r) => r.url.includes("/messages") && String(r.body ?? "").includes(KEY))).toBe(false);
  }
});

test("a key for one project names it and says when it could not be tested", async () => {
  const app = await start(ACME);
  await app.waitFor("secret-card-secret-1");
  expect(said(app)).toContain("只给「acme-web」");
  const down = await start(TAVILY, { status: "saved", check: { ok: false, error: "HTTP 503" } });
  await down.waitFor("secret-receipt-secret-1");
  expect(said(down)).toContain("Tavily 密钥 已保存");
  expect(said(down)).toContain("没能测试");
});

test("a card that scrolled away can be reached with one click", async () => {
  const app = await start(TAVILY, { later: 40 });
  await app.waitFor("secret-jump");
  expect(said(app)).toContain("还缺 Tavily 密钥");
  await app.press("secret-jump");
  await app.waitUntil(() => !app.shows("secret-jump"));
  const settled = await start(TAVILY, { later: 40, status: "saved" });
  await settled.waitFor("后面的第 39 句话");
  expect(settled.shows("secret-jump")).toBe(false);
});
