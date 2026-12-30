import { type App, expect, type OpenOptions, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "orbit", icon: "rocket", color: "teal" }],
  todos: [{ id: "t1", title: "Fix the launch checklist", projectId: "p1", phase: "done" }],
  machines: [{ id: "m1", name: "Studio", kind: "local", online: true }],
  chiefThreads: [
    { id: "chief-1", projectId: null },
    { id: "chief-p1", projectId: "p1" },
  ],
  coordinatorChief: { threadId: "chief-1" },
};

const SPEECH = "nsh-extra/speech";
const hear = (app: App, text: string) => app.fake(SPEECH, "hear", [text]);
const end = (app: App, error?: string) => app.fake(SPEECH, "end", error ? [error] : []);

async function openApp(network: Network = {}, microphone = true) {
  const drafts = new Map<string, string>();
  const sent: string[] = [];
  const scopeOf = (url: string) => url.split("/drafts/")[1]?.split("?")[0] ?? "";
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    modules: {
      "cairn/native": {
        "Microphone.present": microphone,
        "Microphone.allowed": true,
        "Microphone.listen": true,
        "Microphone.take": new Uint8Array(),
        "Microphone.keep": null,
        "Microphone.mute": null,
        "Microphone.level": 0.5,
        "Microphone.rest": null,
        "SystemVoice.voices": [],
        "SystemVoice.record": false,
      },
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/todos/*/messages*": { status: 200, body: { messages: [] } },
      "POST *api/conversations/*/messages": (req) => {
        sent.push(req.body ?? "");
        return { status: 201, body: { id: "m1" } };
      },
      "GET *api/teams/team-demo/drafts/*": (req) => ({ status: 200, body: { content: drafts.get(scopeOf(req.url)) ?? "", updatedAt: 1 } }),
      "PUT *api/teams/team-demo/drafts/*": (req) => {
        const content = (JSON.parse(req.body ?? "{}") as { content?: string }).content ?? "";
        drafts.set(scopeOf(req.url), content);
        return { status: 200, body: { content, updatedAt: 2 } };
      },
      ...network,
    },
  });
  await app.waitFor("id:composer-mic-btn");
  return { app, sent, drafts };
}

const draftText = (app: App) => app.value("id:composer-input") ?? "";
const listening = (app: App) => app.waitUntil(() => app.shows("id:voice-controls"));
const done = (app: App) => app.waitUntil(() => !app.shows("id:voice-controls"));

test("a computer without a microphone says so instead of starting to listen", async () => {
  const { app } = await openApp({}, false);
  await app.press("id:composer-mic-btn");
  await app.waitUntil(() => app.shows("没有可用的麦克风，请接上或换一个后再试"));
  expect(app.shows("id:voice-controls")).toBe(false);
});

test("words appear in the box while speaking and stay after the check mark", async () => {
  const { app } = await openApp();
  await app.press("id:composer-mic-btn");
  await listening(app);
  await app.waitUntil(() => !app.shows("id:composer-send-btn"));
  await hear(app, "把首页");
  expect(draftText(app)).toContain("把首页");
  await hear(app, "把首页的按钮改大一点");
  expect(draftText(app)).toContain("把首页的按钮改大一点");
  await app.press("id:voice-done");
  await done(app);
  expect(draftText(app)).toContain("把首页的按钮改大一点");
  expect(draftText(app).match(/把首页/g)?.length).toBe(1);
  expect(app.shows("id:composer-send-btn")).toBe(true);
});

test("it listens for Chinese whatever the system language is", async () => {
  const { app } = await openApp();
  await app.press("id:composer-mic-btn");
  await listening(app);
  expect(await app.fake(SPEECH, "requests")).toEqual([{ lang: "zh-CN", interim: true }]);
});

test("speech goes in after the text that is already there", async () => {
  const { app } = await openApp();
  await app.type("id:composer-input", "请看：");
  await app.press("id:composer-mic-btn");
  await listening(app);
  await hear(app, "登录页");
  await hear(app, "登录页太慢");
  await app.press("id:voice-done");
  await done(app);
  expect(draftText(app)).toContain("请看：登录页太慢");
});

test("Escape and the cross put back exactly what was there", async () => {
  const { app } = await openApp();
  await app.type("id:composer-input", "原来的话");
  for (const cancel of [() => app.keyboard.press("escape"), () => app.press("id:voice-cancel")]) {
    await app.press("id:composer-mic-btn");
    await listening(app);
    await hear(app, "不要这句");
    expect(draftText(app)).toContain("不要这句");
    await cancel();
    await done(app);
    expect(draftText(app).trim()).toBe("原来的话");
  }
});

test("Return ends dictation without sending; the next one sends", async () => {
  const { app, sent } = await openApp();
  await app.press("id:composer-mic-btn");
  await listening(app);
  await hear(app, "跑一遍测试");
  await app.keyboard.press("enter");
  await done(app);
  expect(sent).toEqual([]);
  await app.press("id:composer-send-btn");
  await app.waitUntil(() => sent.length === 1);
  expect(sent[0]).toContain("跑一遍测试");
});

test("the shortcut starts and ends dictation", async () => {
  const { app } = await openApp();
  await app.keyboard.press("mod+shift+d");
  await listening(app);
  await hear(app, "你好");
  await app.keyboard.press("mod+shift+d");
  await done(app);
  expect(draftText(app)).toContain("你好");
});

test("every failure says what to do and keeps the words heard so far", async () => {
  const said: Record<string, string> = {
    "not-allowed": "允许",
    "audio-capture": "麦克风",
    network: "网络",
    "language-not-supported": "中文",
    unavailable: "听写",
    failed: "再试",
    "no-speech": "没有听到",
  };
  const { app } = await openApp();
  for (const [code, words] of Object.entries(said)) {
    await app.press("id:composer-mic-btn");
    await listening(app);
    await end(app, code);
    await done(app);
    expect(app.texts().join(" ")).toContain(words);
    if (code === "not-allowed") expect(app.shows("id:voice-open-settings")).toBe(true);
  }
  await app.press("id:composer-mic-btn");
  await listening(app);
  await hear(app, "说到一半");
  await end(app, "network");
  await done(app);
  expect(draftText(app)).toContain("说到一半");
});

test("moving to another conversation ends dictation and keeps the words where they were spoken", async () => {
  const { app } = await openApp();
  await app.press("id:composer-mic-btn");
  await listening(app);
  await hear(app, "留在原处");
  await app.press("text:orbit");
  await done(app);
  await app.waitUntil(() => !draftText(app).includes("留在原处"));
  let refused = false;
  await hear(app, "迟到的话").catch(() => {
    refused = true;
  });
  expect(refused).toBe(true);
  expect(draftText(app)).not.toContain("迟到的话");
});

test("repeatedly clicking the mic button 10 times does not freeze voice input or lock the composer", async () => {
  const { app } = await openApp();
  for (let i = 0; i < 10; i += 1) {
    await app.press("id:composer-mic-btn");
    if (app.shows("id:voice-done")) {
      await app.press("id:voice-done");
    } else if (app.shows("id:voice-cancel")) {
      await app.press("id:voice-cancel");
    }
  }
  await done(app);
  await app.press("id:composer-mic-btn");
  await listening(app);
  await hear(app, "连点后还能说话");
  await app.press("id:voice-done");
  await done(app);
  expect(draftText(app)).toContain("连点后还能说话");
});
