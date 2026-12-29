import { expect, type OpenOptions, type StubRequest, test } from "nsh/test";
import type { VoiceCloudTtsProvider, VoiceStatusResponse } from "../../../../packages/shared/src/protocol/voice-wire";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const voiceStatus = (configured: readonly VoiceCloudTtsProvider[] = [], systemAvailable = true): VoiceStatusResponse => ({
  sttAvailable: false,
  sttMachineId: null,
  cloudProviders: [
    { provider: "fish-audio", configured: configured.includes("fish-audio"), defaultModel: "s2.1-pro-free", envKey: "TTS_FISH_AUDIO_API_KEY" },
    { provider: "gemini", configured: configured.includes("gemini"), defaultModel: "gemini-3.8-flash-lite-tts", envKey: "TTS_GEMINI_API_KEY" },
  ],
  localRunners: [],
  systemTts: { available: systemAvailable, engine: systemAvailable ? "macos-say" : null },
  activeVoice: configured[0]
    ? { backend: "cloud", provider: configured[0] }
    : systemAvailable
      ? { backend: "system", provider: "macos-say" }
      : { backend: "none", provider: null },
});

const SPOKEN_ERROR = (code: string) => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body: `data: ${JSON.stringify({ type: "error", code, message: "error", fallback: "none" })}\n\n`,
});

async function start(
  network: Network = {},
  prefs: Record<string, unknown> | null = null,
  machines: unknown[] = [],
  modules?: OpenOptions["modules"],
) {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    ...(modules ? { modules } : {}),
    storage: {
      [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
      ...(prefs ? { [STORAGE_KEYS.VOICE_PREFS]: JSON.stringify(prefs) } : {}),
    },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: { teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [], todos: [], machines },
      },
      "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus() },
      "GET *api/teams/team-demo/secrets": { status: 200, body: [] },
      ...network,
    },
  });
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-advanced");
  await app.waitFor("settings-nav-voice");
  await app.press("settings-nav-voice");
  await app.waitFor("speaker-config-gemini");
  return app;
}

const bodyOf = (request: StubRequest) => JSON.parse(request.body ?? "null");
const saved = (app: Awaited<ReturnType<typeof start>>) =>
  JSON.parse((app.storage() as Record<string, string>)[STORAGE_KEYS.VOICE_PREFS] ?? "{}");

test("without any key the server system voice is active and no auto-read toggle or composer button exists", async () => {
  const app = await start();
  await app.waitFor("speaker-in-use-system");
  expect(app.shows("speaker-use-gemini")).toBe(false);
  expect(app.shows("speaker-auto-read-toggle")).toBe(false);
  expect(app.shows("composer-tts-btn")).toBe(false);
});

test("when server system voice is unavailable it says so and hides try button", async () => {
  const app = await start({
    "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus([], false) },
  });
  expect(app.shows("speaker-try-system")).toBe(false);
  expect(app.shows("当前服务器没有可用的系统声音") || app.shows("No system voice is available on this server")).toBe(true);
});

test("saving a Gemini key stores it under TTS_GEMINI_API_KEY with the selected voice", async () => {
  const stored: unknown[] = [];
  let ready = false;
  const app = await start({
    "GET *api/teams/team-demo/voice/status": () => ({ status: 200, body: voiceStatus(ready ? ["gemini"] : []) }),
    "POST *api/teams/team-demo/secrets": (request) => {
      stored.push(bodyOf(request));
      ready = true;
      return { status: 201, body: { id: "s1" } };
    },
    "POST *api/teams/team-demo/voice/speak": {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: `data: ${JSON.stringify({ type: "done", totalChunks: 0, backend: "cloud", provider: "gemini", fallbackUsed: false })}\n\n`,
    },
  });
  await app.press("speaker-config-gemini");
  await app.waitFor("speaker-sheet");
  await app.type("speaker-key-input", "gm-test-key");
  await app.press("speaker-voice-select");
  await app.chooseMenuItem("普通话女声");
  await app.press("speaker-sheet-confirm");
  await app.waitFor("speaker-in-use-gemini");
  expect(stored).toEqual([{ name: "TTS_GEMINI_API_KEY", value: "gm-test-key", delivery: "plaintext" }]);
  expect(saved(app).speaker).toBe("gemini");
  expect(saved(app).voices).toEqual({ gemini: "zh-cn-techagent-1" });
  await app.press("speaker-use-system");
  await app.waitFor("speaker-in-use-system");
  expect(saved(app).speaker).toBe("system");
});

test("trying system voice uses native SystemVoice without calling server TTS even when a cloud key exists", async () => {
  const asked: unknown[] = [];
  const app = await start(
    {
      "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus(["fish-audio"]) },
      "POST *api/teams/team-demo/voice/speak": (request) => {
        asked.push(bodyOf(request));
        return SPOKEN_ERROR("no_tts_backend");
      },
    },
    null,
    [],
    { "cairn/native": { "SystemVoice.voices": [], "SystemVoice.record": false } },
  );
  await app.press("speaker-try-system");
  await app.waitUntil(() => app.shows("系统没有读出来，请换一个声音"));
  expect(asked).toEqual([]);
});

test("a Fish Audio voice is picked by Mandarin name", async () => {
  const app = await start({
    "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus(["fish-audio"]) },
  });
  await app.press("speaker-config-fish-audio");
  await app.press("speaker-voice-select");
  await app.chooseMenuItem("梓轩（男声）");
  await app.waitUntil(() => app.shows("梓轩（男声）"));
});

test("a key stored in server env cannot be deleted from Settings", async () => {
  const app = await start({
    "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus(["fish-audio"]) },
  });
  app.onDialog(() => "移除");
  await app.press("speaker-config-fish-audio");
  await app.waitFor("speaker-remove");
  await app.press("speaker-remove");
  await app.waitFor("speaker-save-error");
  expect(app.texts().some((text) => text.includes("TTS_FISH_AUDIO_API_KEY"))).toBe(true);
});

for (const [code, fragment] of [
  ["cloud_auth_failed", "不认这个密钥"],
  ["cloud_key_scope", "没有朗读（TTS）权限"],
] as const) {
  test(`a refused key is deleted and reported inside the sheet: ${code}`, async () => {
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
      "POST *api/teams/team-demo/voice/speak": SPOKEN_ERROR(code),
    });
    await app.press("speaker-config-fish-audio");
    await app.waitFor("speaker-sheet");
    await app.type("speaker-key-input", "wrong");
    await app.press("speaker-sheet-confirm");
    await app.waitFor("speaker-save-error");
    expect(app.texts().some((text) => text.includes(fragment))).toBe(true);
    await app.waitUntil(() => kept.length === 0);
    expect(app.shows("speaker-sheet")).toBe(true);
    expect(app.shows("speaker-in-use-system")).toBe(true);
    expect(saved(app).speaker ?? "auto").toBe("auto");
  });
}

for (const [code, words] of [
  ["cloud_auth_failed", "Fish Audio 不认这个密钥，请重新填写"],
  ["cloud_key_scope", "Fish Audio 的密钥没有朗读权限，请新建一个带 TTS 权限的"],
  ["cloud_quota_used", "Fish Audio 的免费次数用完了，请稍后再试"],
] as const) {
  test(`trying a voice surfaces exact failure reason: ${code}`, async () => {
    const app = await start({
      "GET *api/teams/team-demo/voice/status": { status: 200, body: voiceStatus(["fish-audio"]) },
      "POST *api/teams/team-demo/voice/speak": SPOKEN_ERROR(code),
    });
    await app.press("speaker-try-fish-audio");
    await app.waitUntil(() => app.shows(words));
  });
}
