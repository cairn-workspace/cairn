import { expect, test } from "nsh/test";
import { isSpokenId, spokenAnswers } from "./src/lib/spoken-message";
import { parseVoicePrefs } from "./src/lib/voice-prefs";
import { open } from "./test/open-app";
import { STORAGE_KEYS } from "./src/lib/storage-keys";

test("spoken-message and voice-prefs helpers handle TTS state cleanly", () => {
  expect(isSpokenId("voice-abc")).toBe(true);
  expect(isSpokenId("msg-abc")).toBe(false);
  const rows = [
    { id: "u1", from: "user" as const, spoken: true },
    { id: "a1", from: "assistant" as const },
    { id: "u2", from: "user" as const, spoken: false },
    { id: "a2", from: "assistant" as const },
  ];
  expect([...spokenAnswers(rows, (r) => r)]).toEqual(["a1"]);
  expect(parseVoicePrefs(JSON.stringify({ ttsEnabled: true, ttsProvider: "fish-audio" }))).toMatchObject({
    ttsEnabled: true,
    ttsProvider: "fish-audio",
  });
  expect(parseVoicePrefs(JSON.stringify({ ttsEnabled: "yes", ttsProvider: "unknown" }))).toMatchObject({
    ttsEnabled: false,
    ttsProvider: "auto",
  });
});

test("main composer exposes TTS toggle and Settings -> Voice renders SpeakerSettings", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1200,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId: "team-demo",
          user: { id: "u1", name: "Alex Chen" },
          projects: [{ id: "p1", name: "Cairn", icon: "code", color: "teal" }],
          todos: [],
          machines: [],
          chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
          coordinatorChief: { threadId: "c1" },
          providers: { providers: [] },
          models: { groups: [] },
        },
      },
      "GET *conversations/c1/messages*": { status: 200, body: { messages: [] } },
      "GET *oar/sessions?kind=coordinator*": { status: 200, body: { sessions: [] } },
      "GET *oar/sessions?kind=helper*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/team-demo/voice/status": {
        status: 200,
        body: {
          sttAvailable: false,
          sttMachineId: null,
          cloudProviders: [],
          localModels: [],
          localRunners: [],
          systemTts: { available: true, engine: "say" },
          activeVoice: { backend: "system", provider: "say" },
        },
      },
    },
  });

  await app.waitFor("composer-tts-btn");
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  await app.wait(450);
  await app.screenshot(`${shotDir}/01-composer-tts-button.png`).catch(() => undefined);

  await app.press("composer-tts-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-advanced");
  await app.press("settings-nav-advanced");
  await app.waitFor("settings-nav-voice");
  await app.press("settings-nav-voice");
  await app.waitFor("speaker-auto-read-toggle");
  expect(app.shows("speaker-provider-select")).toBe(true);
  expect(app.shows("speaker-test-btn")).toBe(true);
  await app.wait(250);
  await app.screenshot(`${shotDir}/02-voice-settings-speaker.png`).catch(() => undefined);
});
