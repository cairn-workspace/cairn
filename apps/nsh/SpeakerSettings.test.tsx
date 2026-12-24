import { expect, type OpenOptions, type StubRequest, test } from "nsh/test";
import { microphone, voiceStatus } from "./feature-map/world";
import { open } from "./test/open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const TWO_VOICES = [
  { id: "zh.tingting", name: "Tingting", language: "zh-CN", quality: 1 },
  { id: "zh.yue", name: "Yue", language: "zh-CN", quality: 3 },
];
const SPOKEN = { status: 200, headers: { "content-type": "text/event-stream" }, body: `data: ${JSON.stringify({ type: "error", code: "provider_error", message: "bad key", fallback: "none" })}\n\n` };

async function start(network: Network = {}, native: Record<string, {} | null> = {}, prefs: Record<string, unknown> | null = null) {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { "cairn.onboarded.v1": "1", ...(prefs ? { "cairn.voice.prefs.v1": JSON.stringify(prefs) } : {}) },
    modules: microphone(0.1, native),
    network: {
      "GET *api/bootstrap": { status: 200, body: { teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [], todos: [] } },
      "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus() },
      "GET *api/teams/team-demo/secrets": { status: 200, body: [] },
      ...network,
    },
  });
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-voice");
  await app.waitFor("speaker-config-openai");
  return app;
}

const bodyOf = (request: StubRequest) => JSON.parse(request.body ?? "null");
const saved = (app: Awaited<ReturnType<typeof start>>) => JSON.parse((app.storage() as Record<string, string>)["cairn.voice.prefs.v1"] ?? "{}");

test("without any key the system voice is the one in use, and it can be changed", async () => {
  const app = await start({}, { "SystemVoice.voices": TWO_VOICES });
  await app.waitFor("speaker-in-use-system");
  expect(app.shows("speaker-use-openai")).toBe(false);
  await app.press("speaker-system-voice");
  expect(app.menu()?.map((entry) => [entry.label, entry.checked ?? false])).toEqual([["Yue", true], ["Tingting", false]]);
  await app.chooseMenuItem("Tingting");
  await app.waitUntil(() => saved(app).voices?.system === "zh.tingting");
});

test("a computer without a Chinese voice says so instead of offering one", async () => {
  const app = await start({}, { "SystemVoice.voices": [] });
  expect(app.shows("这台电脑没有中文声音")).toBe(true);
  expect(app.shows("speaker-try-system")).toBe(false);
});

test("a key given for OpenAI is stored under its own name, with the voice, and that service reads from then on", async () => {
  const stored: unknown[] = [];
  let ready = false;
  const app = await start({
    "GET *api/teams/team-demo/voice/status": () => ({ status: 200, body: voiceStatus(ready ? ["openai"] : []) }),
    "POST *api/teams/team-demo/secrets": (request) => {
      stored.push(bodyOf(request));
      ready = true;
      return { status: 201, body: { id: "s1" } };
    },
  });
  await app.press("speaker-config-openai");
  await app.waitFor("speaker-sheet");
  await app.type("speaker-key-input", "sk-test");
  await app.press("speaker-voice-select");
  await app.chooseMenuItem("coral");
  await app.press("speaker-sheet-confirm");
  await app.waitFor("speaker-in-use-openai");
  expect(stored).toEqual([{ name: "TTS_OPENAI_API_KEY", value: "sk-test", delivery: "plaintext" }]);
  expect(saved(app).speaker).toBe("openai");
  expect(saved(app).voices).toEqual({ openai: "coral" });
  await app.press("speaker-use-system");
  await app.waitFor("speaker-in-use-system");
  expect(saved(app).speaker).toBe("system");
});

test("a service that cannot read says so and never falls back in silence", async () => {
  const asked: unknown[] = [];
  const app = await start(
    {
      "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus(["minimax"]) },
      "POST *api/teams/team-demo/voice/speak": (request) => {
        asked.push(bodyOf(request));
        return SPOKEN;
      },
    },
    {},
    { speaker: "minimax", voices: { minimax: "female-shaonv" } },
  );
  await app.waitFor("speaker-in-use-minimax");
  await app.press("speaker-try-minimax");
  await app.waitUntil(() => app.shows("MiniMax 没有读出来，请检查密钥和声音"));
  expect(asked).toMatchObject([{ provider: "minimax", voice: "female-shaonv" }]);
  expect(app.audio().filter((call) => call.command === "open").length).toBe(0);
});

test("a key that lives in the server's environment is not pretended away", async () => {
  const app = await start({ "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus(["openai"]) } });
  app.onDialog(() => "移除");
  await app.press("speaker-config-openai");
  await app.press("speaker-remove");
  await app.waitUntil(() => app.texts().some((text) => text.includes("TTS_OPENAI_API_KEY")));
  expect(app.shows("speaker-sheet")).toBe(true);
});

test("the way of speaking is chosen once and kept", async () => {
  const app = await start();
  await app.press("voice-talk-mode");
  await app.chooseMenuItem("按住说话");
  await app.waitUntil(() => saved(app).talkMode === "hold");
});
