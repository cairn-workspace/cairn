import { type App, expect, type OpenOptions, test } from "nsh/test";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const BOOTSTRAP_WITH_RUNNER = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "Cairn Control", icon: "rocket", color: "teal" }],
  todos: [{ id: "t1", title: "Verify runner voice relay", projectId: "p1", phase: "done" }],
  machines: [
    {
      id: "m1",
      name: "Studio-Mac",
      kind: "local",
      online: true,
      capabilities: {
        computerName: "Studio-Mac",
        transcribe: {
          supported: true,
          available: true,
          models: [
            { id: "qwen3-asr-0.6b", label: "Qwen3-ASR", sizeBytes: 645356192, languages: 30, vocabulary: true, state: "ready" },
            { id: "sense-voice-small", label: "SenseVoice", sizeBytes: 252684608, languages: 5, vocabulary: false, state: "absent" },
          ],
        },
      },
    },
  ],
  chiefThreads: [{ id: "chief-1", projectId: null }],
  coordinatorChief: { threadId: "chief-1" },
};

const SPEECH = "nsh-extra/speech";
const MICROPHONE = { "cairn/native": { "Microphone.present": true, "Microphone.allowed": true, "Microphone.listen": true, "Microphone.take": new Uint8Array(3200), "Microphone.level": 0.5, "Microphone.rest": null } };

async function openApp(network: Network = {}) {
  const drafts = new Map<string, string>();
  const scopeOf = (url: string) => url.split("/drafts/")[1]?.split("?")[0] ?? "";
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    modules: MICROPHONE,
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP_WITH_RUNNER },
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/todos/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/teams/team-demo/drafts/*": (req) => ({
        status: 200,
        body: { content: drafts.get(scopeOf(req.url)) ?? "", updatedAt: 1 },
      }),
      "PUT *api/teams/team-demo/drafts/*": (req) => {
        const content = (JSON.parse(req.body ?? "{}") as { content?: string }).content ?? "";
        drafts.set(scopeOf(req.url), content);
        return { status: 200, body: { content, updatedAt: 2 } };
      },
      ...network,
    },
  });
  await app.waitFor("id:composer-mic-btn");
  return app;
}

test("shows fallback notice on HTTP 503 no_capable_runner and switches to system speech", async () => {
  const app = await openApp({
    "POST *api/teams/team-demo/transcriptions/session": {
      status: 503,
      body: {
        error: "No online runner supports voice transcription",
        code: "no_capable_runner",
        fallback: "system-speech",
      },
    },
  });
  await app.press("id:composer-mic-btn");
  await app.waitFor("id:voice-fallback-notice");
  expect(app.texts().join(" ")).toContain("Qwen3-ASR 没有连上");
  expect(app.shows("id:voice-use-system")).toBe(true);
  await app.press("id:voice-use-system");
  await app.waitUntil(() => app.shows("id:voice-controls"));
  expect(app.shows("id:voice-fallback-notice")).toBe(false);
  await app.fake(SPEECH, "hear", ["帮我把 Cairn Control 的语音转写 PR 合入 main"]);
  await app.press("id:voice-done");
  await app.waitUntil(() => !app.shows("id:voice-controls"));
  expect(app.value("id:composer-input") ?? "").toContain("Cairn Control");
});

test("models are downloaded and removed from settings, and learned words go with the recording", async () => {
  const asked: string[] = [];
  let session = "";
  const app = await openApp({
    "POST *api/machines/m1/speech-models/*": (req) => {
      asked.push(`POST ${req.url.split("/").at(-1)}`);
      return { status: 202, body: { ok: true } };
    },
    "DELETE *api/machines/m1/speech-models/*": (req) => {
      asked.push(`DELETE ${req.url.split("/").at(-1)}`);
      return { status: 202, body: { ok: true } };
    },
    "POST *api/teams/team-demo/transcriptions/session": (req) => {
      session = req.body ?? "";
      return { status: 500, body: {} };
    },
  });
  await app.press("id:composer-mic-btn");
  await app.waitFor("id:voice-fallback-notice");
  expect(JSON.parse(session)).toEqual({ machineId: "m1", model: "qwen3-asr-0.6b", vocabulary: [] });
  await app.press("id:voice-fallback-cancel");
  await app.keyboard.press("cmd+,");
  await app.waitFor("id:settings-nav-advanced-toggle");
  await app.press("id:settings-nav-advanced-toggle");
  await app.waitFor("id:settings-nav-voice");
  await app.press("id:settings-nav-voice");
  await app.waitFor("id:voice-settings-section");
  expect(app.texts().join(" ")).toContain("自动识别 30 种语言");
  await app.press("id:voice-model-install-sense-voice-small");
  await app.waitUntil(() => asked.length === 1);
  await app.press("id:voice-model-remove-qwen3-asr-0.6b");
  await app.waitUntil(() => asked.length === 2);
  expect(asked).toEqual(["POST sense-voice-small", "DELETE qwen3-asr-0.6b"]);
});

test("cancelling fallback notice hides it without starting speech", async () => {
  const app = await openApp({
    "POST *api/teams/team-demo/transcriptions/session": {
      status: 503,
      body: {
        error: "No online runner supports voice transcription",
        code: "no_capable_runner",
        fallback: "system-speech",
      },
    },
  });
  await app.press("id:composer-mic-btn");
  await app.waitFor("id:voice-fallback-notice");
  await app.press("id:voice-fallback-cancel");
  await app.waitUntil(() => !app.shows("id:voice-fallback-notice"));
  expect(app.shows("id:voice-controls")).toBe(false);
});

test("Claude Duet voice bar shows waveform and voice-send finishes and sends", async () => {
  const sent: string[] = [];
  const drafts = new Map<string, string>();
  const scopeOf = (url: string) => url.split("/drafts/")[1]?.split("?")[0] ?? "";
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.VOICE_PREFS]: JSON.stringify({ engine: "system", triggerMode: "both", soundCue: true }),
    },
    modules: MICROPHONE,
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP_WITH_RUNNER },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/todos/*/messages*": { status: 200, body: { messages: [] } },
      "POST *api/conversations/*/messages": (req) => {
        sent.push(req.body ?? "");
        return { status: 201, body: { id: "m1" } };
      },
      "GET *api/teams/team-demo/drafts/*": (req) => ({
        status: 200,
        body: { content: drafts.get(scopeOf(req.url)) ?? "", updatedAt: 1 },
      }),
      "PUT *api/teams/team-demo/drafts/*": (req) => {
        const content = (JSON.parse(req.body ?? "{}") as { content?: string }).content ?? "";
        drafts.set(scopeOf(req.url), content);
        return { status: 200, body: { content, updatedAt: 2 } };
      },
    },
  });
  await app.waitFor("id:composer-mic-btn");
  await app.press("id:composer-mic-btn");
  await app.waitFor("id:voice-waveform");
  expect(app.shows("id:voice-cancel")).toBe(true);
  expect(app.shows("id:voice-done")).toBe(true);
  expect(app.shows("id:voice-send")).toBe(true);
  await app.waitUntil(() => !app.shows("id:composer-send-btn"));
  await app.fake(SPEECH, "hear", ["把 Cairn Control 的语音条做好"]);
  await app.press("id:voice-send");
  await app.waitUntil(() => sent.length === 1);
  expect(sent[0]).toContain("Cairn Control");
});
