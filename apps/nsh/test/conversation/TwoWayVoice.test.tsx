import { expect, type StubRequest, type StubResponse, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const microphone = (level = 0.5, over: Record<string, {} | null> = {}) => ({
  "cairn/native": {
    "Microphone.present": true,
    "Microphone.allowed": true,
    "Microphone.listen": true,
    "Microphone.take": new Uint8Array(3200),
    "Microphone.keep": null,
    "Microphone.mute": null,
    "Microphone.level": level,
    "Microphone.rest": null,
    "SystemVoice.voices": [{ id: "zh.tingting", name: "Tingting", language: "zh-CN", quality: 1 }],
    "SystemVoice.record": true,
    ...over,
  } as Record<string, {} | null>,
});

const say = (id: string, role: string, content: string, at: number) => ({ id, role, content, createdAt: at });
const events = (list: readonly { type: string }[]) =>
  list.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const SPOKEN = events([
  { type: "summary", summary: {} } as { type: string },
  {
    type: "audio",
    chunkIndex: 0,
    totalChunks: 1,
    sentence: "周五之前能好。",
    mimeType: "audio/mpeg",
    audioBase64: "AAAA",
    backend: "cloud",
    provider: "fish-audio",
  } as { type: string },
  { type: "done", totalChunks: 1 } as { type: string },
]);
const NO_VOICE = events([
  { type: "error", code: "no_tts_backend", message: "none", fallback: "configure-cloud-byok" } as { type: string },
]);

async function start(
  speech: string | StubResponse,
  level = 0.9,
  more: { prefs?: Record<string, unknown>; native?: Record<string, {} | null> } = {},
) {
  let talk: Record<string, unknown>[] = [
    say("u1", "user", "先看看付款页", 1),
    say("a1", "assistant", "看完了。", 2),
  ];
  const sent: string[] = [];
  const spoken: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      ...(more.prefs ? { [STORAGE_KEYS.VOICE_PREFS]: JSON.stringify(more.prefs) } : {}),
    },
    modules: microphone(level, more.native),
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen", locale: "zh" },
          projects: [],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", title: "Coordinator" }],
          coordinatorChief: { threadId: "c1", chief: {} },
        },
      }),
      "GET *api/conversations/*": () => ({ status: 200, body: { messages: talk, activeRun: null } }),
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "POST *conversations/c1/messages*": (req: StubRequest) => {
        const { content, clientMessageId } = JSON.parse(req.body || "{}") as {
          content: string;
          clientMessageId: string;
        };
        sent.push(content);
        const at = 10 + sent.length * 2;
        talk = [
          ...talk,
          { ...say(`u-${at}`, "user", content, at), clientMessageId },
          say(`a-${at}`, "assistant", "周五之前能好，我先改付款页。", at + 1),
        ];
        return { status: 200, body: { ok: true, messageId: `u-${at}` } };
      },
      "POST *voice/speak": (req: StubRequest) => {
        const asked = JSON.parse(req.body || "{}") as { text: string };
        spoken.push(asked.text);
        requests.push(asked);
        return typeof speech === "string"
          ? { status: 200, headers: { "content-type": "text/event-stream" }, body: speech }
          : speech;
      },
    },
  });
  await app.waitFor("看完了。");
  return { app, sent, spoken, requests };
}

const hear = (app: Awaited<ReturnType<typeof start>>["app"], words: string) =>
  app.fake("nsh-extra/speech", "hear", [words]);

const playedFiles = (app: Awaited<ReturnType<typeof start>>["app"], command: string) =>
  app.audio().flatMap((call) => (call.command === command && !call.src.includes("sounds/") ? [call.src.split(".").at(-1)] : []));

const hearAgain = async (app: Awaited<ReturnType<typeof start>>["app"], times: number) => {
  for (let tries = 0; tries < 60; tries += 1) {
    if (((await app.fake("nsh-extra/speech", "requests")) as unknown[]).length >= times) return;
    await app.wait(50);
  }
  throw new Error(`it did not listen ${times} times`);
};

const ask = async (app: Awaited<ReturnType<typeof start>>["app"], words: string) => {
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await hear(app, words);
  await app.press("talk-say");
};

test("an empty message box offers to talk with no separate speaker button, and words turn the same place into send", async () => {
  const { app } = await start(SPOKEN);
  await app.waitFor("composer-talk-btn");
  expect(app.shows("composer-send-btn")).toBe(false);
  expect(app.shows("composer-tts-btn")).toBe(false);
  const place = app.layout("composer-talk-btn")!;
  await app.type("composer-input", "好的");
  await app.waitFor("composer-send-btn");
  expect(app.shows("composer-talk-btn")).toBe(false);
  expect(app.layout("composer-send-btn")).toMatchObject({ x: place.x, width: place.width });
  await app.clear("composer-input");
  await app.waitFor("composer-talk-btn");
});

test("a pause sends what was said, the answer is spoken, and then it listens again", async () => {
  const { app, sent, spoken } = await start(SPOKEN, 0.1);
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await hear(app, "什么时候能好");
  await app.waitUntil(() => sent.length === 1);
  expect(sent[0]).toBe("什么时候能好");
  await app.waitUntil(() => app.audio().some((call) => call.command === "open"));
  expect(spoken).toEqual(["周五之前能好，我先改付款页。"]);
  expect(app.shows("text:周五之前能好。")).toBe(true);
  await app.endAudio();
  await app.waitFor("talk-say");
  expect(sent.length).toBe(1);
  await app.press("talk-end");
  await app.waitFor("composer-talk-btn");
  expect(
    app
      .audio()
      .flatMap((call) => (call.command === "play" && call.src.endsWith(".wav") ? [call.src.split("/").at(-1)] : [])),
  ).toEqual(["talk-start.wav", "talk-end.wav"]);
});

test("cutting in stops the voice and listens", async () => {
  const { app, sent } = await start(SPOKEN);
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await hear(app, "什么时候能好");
  await app.press("talk-say");
  await app.waitUntil(() => sent.length === 1 && app.audio().some((call) => call.command === "open"));
  await app.press("talk-break-in");
  await app.waitFor("talk-say");
  expect(app.audio().some((call) => call.command === "close")).toBe(true);
});

test("without a voice on the server the system reads the answer, sentence by sentence", async () => {
  const recorded: string[][] = [];
  const { app, sent } = await start(NO_VOICE, 0.1, {
    native: {
      "SystemVoice.record": async (text: string, voice: string, path: string) => {
        recorded.push([text, voice, path]);
        return true;
      },
    },
  });
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await hear(app, "什么时候能好");
  await app.waitUntil(() => sent.length === 1 && playedFiles(app, "open").length === 1);
  expect(playedFiles(app, "open")).toEqual(["wav"]);
  expect(recorded.map(([text, voice]) => [text, voice])).toEqual([["周五之前能好，我先改付款页。", "zh.tingting"]]);
  await app.endAudio();
  await app.waitFor("talk-say");
});

test("a sentence is read to its end while the next ones are still coming", async () => {
  const audio = (chunkIndex: number, sentence: string) =>
    ({
      type: "audio",
      chunkIndex,
      totalChunks: 2,
      sentence,
      mimeType: "audio/mpeg",
      audioBase64: "AAAA",
      backend: "cloud",
      provider: "fish-audio",
    }) as { type: string };
  const { app } = await start(
    {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: events([audio(0, "周五之前能好。")]),
      parts: [{ delay: 800, body: events([audio(1, "我先改付款页。")]) }],
    },
    0.1,
  );
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await hear(app, "什么时候能好");
  await app.waitFor("text:周五之前能好。");
  await app.wait(1500);
  expect(app.shows("text:周五之前能好。")).toBe(true);
  expect(playedFiles(app, "open").length).toBe(1);
  await app.endAudio();
  await app.waitFor("text:我先改付款页。");
});

test("a computer with no voice at all keeps the answer on screen, says so once, and the conversation goes on", async () => {
  const { app, sent } = await start(NO_VOICE, 0.1, { native: { "SystemVoice.voices": [] } });
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await hear(app, "什么时候能好");
  await app.waitUntil(() => sent.length === 1 && app.texts().some((t) => t.includes("没有可用的朗读声音")));
  await app.waitFor("talk-say");
  expect(playedFiles(app, "open")).toEqual([]);
});

test("speaking over the answer stops it, and what was said is the next message", async () => {
  const { app, sent } = await start(SPOKEN);
  await ask(app, "什么时候能好");
  await app.waitUntil(() => playedFiles(app, "open").length === 1);
  await hearAgain(app, 2);
  await hear(app, "等一下，先改登录页");
  await app.waitFor("talk-say");
  await app.waitUntil(() => playedFiles(app, "close").length === 1);
  await app.press("talk-say");
  await app.waitUntil(() => sent.length === 2);
  expect(sent[1]).toBe("等一下，先改登录页");
});

test("typing while the answer is read sends it like any message, and half a sentence is left alone", async () => {
  const { app, sent } = await start(SPOKEN, 0.1);
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await hear(app, "什么时候能好");
  await app.waitUntil(() => sent.length === 1 && playedFiles(app, "open").length === 1);
  await app.type("composer-input", "顺便");
  await app.endAudio();
  await app.wait(2500);
  expect(sent.length).toBe(1);
  expect(app.value("composer-input")).toContain("顺便");
  await app.type("composer-input", "改登录页");
  await app.press("talk-say");
  await app.waitUntil(() => sent.length === 2);
  expect(sent[1]).toBe("顺便改登录页");
  await app.waitUntil(() => playedFiles(app, "open").length === 2);
  await app.type("composer-input", "停一下");
  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.length === 3);
  expect(sent[2]).toBe("停一下");
  expect(app.shows("talk-end")).toBe(true);
});

test("a noise that is no word only holds the answer for a moment", async () => {
  const { app, sent } = await start(SPOKEN);
  await ask(app, "什么时候能好");
  await app.waitUntil(() => playedFiles(app, "open").length === 1);
  await app.wait(300);
  expect(playedFiles(app, "resume").length).toBe(0);
  await app.waitUntil(() => playedFiles(app, "resume").length === 1);
  const held = app.audio().filter((call) => call.command === "pause").length;
  await app.wait(1000);
  expect(app.audio().filter((call) => call.command === "pause").length).toBe(held);
  expect(app.shows("talk-break-in")).toBe(true);
  expect(sent.length).toBe(1);
});

test("silence never ends the conversation", async () => {
  const { app } = await start(SPOKEN, 0.1);
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await app.fake("nsh-extra/speech", "end", ["no-speech"]);
  await hearAgain(app, 2);
  expect(app.shows("talk-say")).toBe(true);
  await hear(app, "还在吗");
});

test("muted, the conversation stays and hears nothing; the same button brings it back", async () => {
  const { app, sent } = await start(SPOKEN, 0.1);
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await app.press("talk-mic");
  await app.waitFor("talk-muted");
  let deaf = false;
  await hear(app, "这句不该听到").catch(() => {
    deaf = true;
  });
  expect(deaf).toBe(true);
  expect(app.shows("talk-end")).toBe(true);
  await app.keyboard.press("mod+shift+d");
  await app.waitUntil(() => !app.shows("talk-muted"));
  await hear(app, "什么时候能好？");
  await app.waitUntil(() => sent.length === 1);
});

test("held, the microphone listens and sends on release without waiting for a pause", async () => {
  const { app, sent } = await start(SPOKEN, 0.9, { prefs: { talkMode: "hold" } });
  await app.press("composer-talk-btn");
  await app.waitFor("talk-muted");
  await app.dragAndHold("talk-mic", { x: 0, y: 0 });
  await app.waitUntil(() => !app.shows("talk-muted"));
  await hear(app, "因为");
  await app.wait(400);
  await app.drop();
  await app.waitUntil(() => sent.length === 1);
  expect(sent[0]).toBe("因为");
  await app.waitUntil(() => playedFiles(app, "open").length === 1);
  await app.endAudio();
  await app.waitFor("talk-muted");
});

test("Escape ends the conversation and drops the half sentence", async () => {
  const { app, sent } = await start(SPOKEN);
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await hear(app, "半句");
  await app.keyboard.press("escape");
  await app.waitFor("composer-talk-btn");
  expect(app.value("composer-input")).toBe("");
  expect(sent.length).toBe(0);
});

test("a chosen service that does not answer is stood in for by the downloaded voice, and says so once", async () => {
  const standIn = events([
    {
      type: "audio",
      chunkIndex: 0,
      totalChunks: 1,
      sentence: "周五之前能好。",
      mimeType: "audio/wav",
      audioBase64: "AAAA",
      backend: "local",
      provider: "matcha-zh-en",
    } as { type: string },
    { type: "done", totalChunks: 1, fallbackUsed: true } as { type: string },
  ]);
  const { app, requests } = await start(standIn, 0.1, { prefs: { speaker: "fish-audio" } });
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await hear(app, "什么时候能好");
  await app.waitUntil(() => app.shows("选的声音没有读出来，先用本地声音读"));
  expect(requests).toMatchObject([{ provider: "fish-audio", allowLocalFallback: true }]);
  await app.waitUntil(() => playedFiles(app, "open").length === 1);
});

test("server TTS HTTP 500 with auto speaker falls back to local SystemVoice and speaks", async () => {
  const recorded: string[][] = [];
  const { app, sent } = await start(
    { status: 500, body: JSON.stringify({ error: "tts backend error" }) },
    0.1,
    {
      native: {
        "SystemVoice.record": async (text: string, voice: string, path: string) => {
          recorded.push([text, voice, path]);
          return true;
        },
      },
    },
  );
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await hear(app, "什么时候能好");
  await app.waitUntil(() => sent.length === 1 && playedFiles(app, "open").length === 1);
  expect(playedFiles(app, "open")).toEqual(["wav"]);
  expect(recorded.map(([text, voice]) => [text, voice])).toEqual([["周五之前能好，我先改付款页。", "zh.tingting"]]);
  await app.endAudio();
  await app.waitFor("talk-say");
});

