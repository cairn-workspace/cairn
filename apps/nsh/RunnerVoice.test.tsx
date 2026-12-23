import { type App, expect, type OpenOptions, test } from "nsh/test";
import { open } from "./test/open-app";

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
        transcribe: { supported: true, available: true, sampleRate: 16000, streaming: true },
      },
    },
  ],
  chiefThreads: [{ id: "chief-1", projectId: null }],
  coordinatorChief: { threadId: "chief-1" },
};

const SPEECH = "nsh-extra/speech";
const MICROPHONE = { "cairn/native": { "Microphone.present": true, "Microphone.listen": null, "Microphone.level": 0.5, "Microphone.rest": null } };

async function openApp(network: Network = {}) {
  const drafts = new Map<string, string>();
  const scopeOf = (url: string) => url.split("/drafts/")[1]?.split("?")[0] ?? "";
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { "cairn.onboarded.v1": "1" },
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
  expect(app.texts().join(" ")).toContain("无可用转写执行机");
  expect(app.shows("id:voice-use-system")).toBe(true);
  await app.press("id:voice-use-system");
  await app.waitUntil(() => app.shows("id:voice-controls"));
  expect(app.shows("id:voice-fallback-notice")).toBe(false);
  await app.fake(SPEECH, "hear", ["帮我把 Cairn Control 的语音转写 PR 合入 main"]);
  await app.press("id:voice-done");
  await app.waitUntil(() => !app.shows("id:voice-controls"));
  expect(app.value("id:composer-input") ?? "").toContain("Cairn Control");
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
      "cairn.onboarded.v1": "1",
      "cairn.voice.prefs.v1": JSON.stringify({ engine: "system", language: "zh-en", triggerMode: "both", soundCue: true, customVocabulary: "Cairn Control" }),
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
