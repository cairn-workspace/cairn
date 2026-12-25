import { expect, type StubRequest, type StubResponse, test } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

const say = (id: string, role: string, content: string, at: number) => ({ id, role, content, createdAt: at });
const events = (list: readonly { type: string }[]) => list.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const SPOKEN = events([
  { type: "summary", summary: {} } as { type: string },
  { type: "audio", chunkIndex: 0, totalChunks: 1, sentence: "周五之前能好。", mimeType: "audio/mpeg", audioBase64: "AAAA", backend: "cloud", provider: "openai" } as { type: string },
  { type: "done", totalChunks: 1 } as { type: string },
]);
const NO_VOICE = events([{ type: "error", code: "no_tts_backend", message: "none", fallback: "configure-cloud-byok" } as { type: string }]);

async function start(speech: string, level = 0.9) {
  let talk = [say("u1", "user", "先看看付款页", 1), say("a1", "assistant", "看完了。", 2)];
  const sent: string[] = [];
  const spoken: string[] = [];
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.LEGACY_ONBOARDED]: "1" },
    modules: { "cairn/native": { "Microphone.present": true, "Microphone.allowed": true, "Microphone.listen": true, "Microphone.take": new Uint8Array(3200), "Microphone.level": level, "Microphone.rest": null } },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: {
          teamId: "team-demo", user: { id: "u1", name: "Alex Chen", locale: "zh" }, projects: [], todos: [], machines: [],
          chiefThreads: [{ id: "c1", title: "Coordinator" }], coordinatorChief: { threadId: "c1", chief: {} },
        },
      }),
      "GET *api/conversations/*": () => ({ status: 200, body: { messages: talk, activeRun: null } }),
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "POST *conversations/c1/messages*": (req: StubRequest) => {
        const { content } = JSON.parse(req.body || "{}") as { content: string };
        sent.push(content);
        const at = 10 + sent.length * 2;
        talk = [...talk, say(`u-${at}`, "user", content, at), say(`a-${at}`, "assistant", "周五之前能好，我先改付款页。", at + 1)];
        return { status: 200, body: { ok: true, messageId: `u-${at}` } };
      },
      "POST *voice/speak": (req: StubRequest) => {
        spoken.push((JSON.parse(req.body || "{}") as { text: string }).text);
        return { status: 200, headers: { "content-type": "text/event-stream" }, body: speech } as StubResponse;
      },
    },
  });
  await app.waitFor("看完了。");
  return { app, sent, spoken };
}

const hear = (app: Awaited<ReturnType<typeof start>>["app"], words: string) => app.fake("nsh-extra/speech", "hear", [words]);

test("an empty message box offers to talk, and words turn the same place into send", async () => {
  const { app } = await start(SPOKEN);
  await app.waitFor("composer-talk-btn");
  expect(app.shows("composer-send-btn")).toBe(false);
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
  expect(app.audio().flatMap((call) => (call.command === "play" && call.src.endsWith(".wav") ? [call.src.split("/").at(-1)] : []))).toEqual(["talk-start.wav", "talk-end.wav"]);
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

test("without a voice the answer stays on screen, it says so once, and the conversation goes on", async () => {
  const { app, sent } = await start(NO_VOICE);
  await app.press("composer-talk-btn");
  await app.waitFor("talk-say");
  await hear(app, "什么时候能好");
  await app.press("talk-say");
  await app.waitUntil(() => sent.length === 1 && app.texts().some((t) => t.includes("还没有配置朗读语音")));
  await app.waitFor("talk-say");
  expect(app.audio().some((call) => call.command === "open")).toBe(false);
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
