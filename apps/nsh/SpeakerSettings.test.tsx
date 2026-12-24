import { expect, type OpenOptions, type StubRequest, test } from "nsh/test";
import { localVoices, microphone, voiceStatus } from "./feature-map/world";
import { open } from "./test/open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const TWO_VOICES = [
  { id: "zh.tingting", name: "Tingting", language: "zh-CN", quality: 1 },
  { id: "zh.yue", name: "Yue", language: "zh-CN", quality: 3 },
];
const SPOKEN = { status: 200, headers: { "content-type": "text/event-stream" }, body: `data: ${JSON.stringify({ type: "error", code: "provider_error", message: "bad key", fallback: "none" })}\n\n` };

async function start(network: Network = {}, native: Record<string, {} | null> = {}, prefs: Record<string, unknown> | null = null, machines: unknown[] = []) {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { "cairn.onboarded.v1": "1", ...(prefs ? { "cairn.voice.prefs.v1": JSON.stringify(prefs) } : {}) },
    modules: microphone(0.1, native),
    network: {
      "GET *api/bootstrap": { status: 200, body: { teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [], todos: [], machines } },
      "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus() },
      "GET *api/teams/team-demo/secrets": { status: 200, body: [] },
      ...network,
    },
  });
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-voice");
  await app.waitFor("speaker-config-gemini");
  return app;
}

const bodyOf = (request: StubRequest) => JSON.parse(request.body ?? "null");
const saved = (app: Awaited<ReturnType<typeof start>>) => JSON.parse((app.storage() as Record<string, string>)["cairn.voice.prefs.v1"] ?? "{}");

test("without any key the system voice is the one in use, and it can be changed", async () => {
  const app = await start({}, { "SystemVoice.voices": TWO_VOICES });
  await app.waitFor("speaker-in-use-system");
  expect(app.shows("speaker-use-gemini")).toBe(false);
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

test("a key given for Gemini is stored under its own name, with the voice, and that service reads from then on", async () => {
  const stored: unknown[] = [];
  let ready = false;
  const app = await start({
    "GET *api/teams/team-demo/voice/status": () => ({ status: 200, body: voiceStatus(ready ? ["gemini"] : []) }),
    "POST *api/teams/team-demo/secrets": (request) => {
      stored.push(bodyOf(request));
      ready = true;
      return { status: 201, body: { id: "s1" } };
    },
  });
  await app.press("speaker-config-gemini");
  await app.waitFor("speaker-sheet");
  await app.type("speaker-key-input", "sk-test");
  await app.press("speaker-voice-select");
  await app.chooseMenuItem("普通话女声");
  await app.press("speaker-sheet-confirm");
  await app.waitFor("speaker-in-use-gemini");
  expect(stored).toEqual([{ name: "TTS_GEMINI_API_KEY", value: "sk-test", delivery: "plaintext" }]);
  expect(saved(app).speaker).toBe("gemini");
  expect(saved(app).voices).toEqual({ gemini: "zh-cn-techagent-1" });
  await app.press("speaker-use-system");
  await app.waitFor("speaker-in-use-system");
  expect(saved(app).speaker).toBe("system");
});

test("a service that cannot read says so and never falls back in silence", async () => {
  const asked: unknown[] = [];
  const app = await start(
    {
      "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus(["fish-audio"]) },
      "POST *api/teams/team-demo/voice/speak": (request) => {
        asked.push(bodyOf(request));
        return SPOKEN;
      },
    },
    {},
    { speaker: "fish-audio", voices: { "fish-audio": "my-voice" } },
  );
  await app.waitFor("speaker-in-use-fish-audio");
  await app.press("speaker-try-fish-audio");
  await app.waitUntil(() => app.shows("Fish Audio 没有读出来，请检查密钥和声音"));
  expect(asked).toMatchObject([{ provider: "fish-audio", voice: "my-voice", allowLocalFallback: false }]);
  expect(app.audio().filter((call) => call.command === "open").length).toBe(0);
});

test("a key that lives in the server's environment is not pretended away", async () => {
  const app = await start({ "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus(["gemini"]) } });
  app.onDialog(() => "移除");
  await app.press("speaker-config-gemini");
  await app.press("speaker-remove");
  await app.waitUntil(() => app.texts().some((text) => text.includes("TTS_GEMINI_API_KEY")));
  expect(app.shows("speaker-sheet")).toBe(true);
});

test("the way of speaking is chosen once and kept", async () => {
  const app = await start();
  await app.press("voice-talk-mode");
  await app.chooseMenuItem("按住说话");
  await app.waitUntil(() => saved(app).talkMode === "hold");
});

const computer = (matcha: "absent" | "ready") => ({
  id: "m1",
  name: "Studio-Mac",
  kind: "local",
  online: true,
  capabilities: {
    transcribe: { supported: true, models: [{ id: "sense-voice-small", label: "SenseVoice", sizeBytes: 1, languages: 5, vocabulary: false, state: "absent" }] },
    tts: localVoices(matcha),
  },
});

test("a voice is downloaded onto the computer from settings, and reads once it is there", async () => {
  const asked: string[] = [];
  const app = await start(
    { "POST *api/machines/m1/speech-models/*": (request) => (asked.push(request.url.split("/").at(-1) ?? ""), { status: 202, body: { ok: true } }) },
    { "SystemVoice.voices": TWO_VOICES },
    null,
    [computer("absent")],
  );
  await app.waitFor("speaker-in-use-system");
  expect(app.shows("speaker-try-matcha-zh-en")).toBe(false);
  await app.press("voice-model-install-matcha-zh-en");
  await app.waitUntil(() => asked.length === 1);
  expect(asked).toEqual(["matcha-zh-en"]);
  expect(saved(app).speaker).toBe("local:matcha-zh-en");
  expect(app.shows("speaker-in-use-system")).toBe(true);
});

test("a downloaded voice is used without being chosen, and trying it asks for nothing else", async () => {
  const asked: unknown[] = [];
  const app = await start(
    { "POST *api/teams/team-demo/voice/speak": (request) => (asked.push(bodyOf(request)), SPOKEN) },
    {},
    { speaker: "local:matcha-zh-en" },
    [computer("ready")],
  );
  await app.waitFor("speaker-in-use-matcha-zh-en");
  await app.press("speaker-try-matcha-zh-en");
  await app.waitUntil(() => asked.length === 1);
  expect(asked).toMatchObject([{ localModelId: "matcha-zh-en" }]);
  expect(Object.keys(asked[0] as object)).not.toContain("provider");
  await app.waitUntil(() => app.shows("Matcha 没有读出来，请重试"));
});

for (const [code, words] of [["cloud_auth_failed", "Fish Audio 不认这个密钥，请重新填写"], ["cloud_key_scope", "Fish Audio 的密钥没有朗读权限，请新建一个带 TTS 权限的"], ["cloud_quota_used", "Fish Audio 的免费次数用完了，请稍后再试"]] as const) {
  test(`trying a voice says why it stayed silent: ${code}`, async () => {
    const app = await start({
      "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus(["fish-audio"]) },
      "POST *api/teams/team-demo/voice/speak": { ...SPOKEN, body: SPOKEN.body.replace("provider_error", code) },
    });
    await app.press("speaker-try-fish-audio");
    await app.waitUntil(() => app.shows(words));
  });
}

test("a Fish Audio voice is picked by name, not typed as an ID", async () => {
  const app = await start({ "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus(["fish-audio"]) } });
  await app.press("speaker-config-fish-audio");
  await app.press("speaker-voice-select");
  await app.chooseMenuItem("梓轩（男声）");
  await app.waitUntil(() => app.shows("梓轩（男声）"));
});

for (const [code, words] of [["cloud_auth_failed", "Fish Audio 不认这个密钥"], ["cloud_key_scope", "这个密钥没有朗读（TTS）权限"]] as const) {
  test(`a key the service refuses is not kept, and the sheet says why: ${code}`, async () => {
    let kept: { id: string; name: string }[] = [];
    const app = await start({
      "GET *api/teams/team-demo/voice/status": () => ({ status: 200, body: voiceStatus(kept.length > 0 ? ["fish-audio"] : []) }),
      "GET *api/teams/team-demo/secrets": () => ({ status: 200, body: kept }),
      "POST *api/teams/team-demo/secrets": (request) => {
        kept = [{ id: "s1", name: bodyOf(request).name }];
        return { status: 201, body: { id: "s1" } };
      },
      "DELETE *api/teams/team-demo/secrets/s1": () => {
        kept = [];
        return { status: 200, body: { ok: true } };
      },
      "POST *api/teams/team-demo/voice/speak": { ...SPOKEN, body: SPOKEN.body.replace("provider_error", code) },
    }, { "SystemVoice.voices": TWO_VOICES });
    await app.press("speaker-config-fish-audio");
    await app.waitFor("speaker-sheet");
    await app.type("speaker-key-input", "wrong");
    await app.press("speaker-sheet-confirm");
    await app.waitFor("speaker-save-error");
    expect(app.texts().some((text) => text.includes(words))).toBe(true);
    await app.waitUntil(() => kept.length === 0);
    expect(app.shows("speaker-sheet")).toBe(true);
    expect(app.shows("speaker-in-use-system")).toBe(true);
    expect(saved(app).speaker ?? "auto").toBe("auto");
  });
}
