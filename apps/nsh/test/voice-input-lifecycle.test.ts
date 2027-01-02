import { type App, expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../src/lib/storage-keys";
import {
  createVoiceInput,
  type VoiceEditorPort,
  type VoiceSpeechPort,
  type VoiceSpeechSession,
} from "../src/lib/voice-input";
import { open } from "./open-app";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "orbit", icon: "rocket", color: "teal" }],
  todos: [],
  machines: [{ id: "m1", name: "Studio", kind: "local", online: true }],
  chiefThreads: [{ id: "chief-1", projectId: null }],
  coordinatorChief: { threadId: "chief-1" },
};

const SPEECH = "nsh-extra/speech";
const hear = (app: App, text: string) => app.fake(SPEECH, "hear", [text]);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function makeStubEditor(): VoiceEditorPort & { editable: () => boolean } {
  let editable = true;
  return {
    selection: { type: "text", anchor: 0, head: 0 },
    doc: { type: "doc", content: [] },
    characters: () => 0,
    textBetween: () => "",
    run: () => true,
    setContent: () => true,
    setEditable: (next: boolean) => {
      editable = next;
    },
    focus: () => {},
    editable: () => editable,
  };
}

function makeHangingSpeech(): {
  speech: VoiceSpeechPort;
  emit: (event: "start" | "result" | "end", payload?: unknown) => void;
  counts: { stop: number; abort: number };
} {
  const startListeners: Array<() => void> = [];
  const counts = { stop: 0, abort: 0 };
  const session: VoiceSpeechSession = {
    on(event: string, fn: (...args: never[]) => void) {
      if (event === "start") startListeners.push(fn as () => void);
      return () => {};
    },
    stop() {
      counts.stop += 1;
      // Intentionally never emits "end" to reproduce the frozen native SpeechSession.
    },
    abort() {
      counts.abort += 1;
    },
  };
  const speech: VoiceSpeechPort = {
    available: async () => true,
    start: () => session,
  };
  return {
    speech,
    counts,
    emit(event: "start" | "result" | "end") {
      if (event === "start") {
        for (const fn of startListeners) fn();
      }
    },
  };
}

async function openVoiceApp() {
  const app = await open("../App.tsx", {
    clock: {},
    platform: "macos",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    modules: {
      "cairn/native": {
        "Microphone.present": true,
        "Microphone.allowed": true,
        "Microphone.listen": true,
        "Microphone.take": new Uint8Array(),
        "Microphone.keep": null,
        "Microphone.mute": null,
        "Microphone.level": 0.4,
        "Microphone.rest": null,
        "SystemVoice.voices": [],
        "SystemVoice.record": false,
      },
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/todos/*/messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("id:composer-mic-btn");
  return app;
}

test("rapidly clicking mic button 10 times never freezes voice input or hides composer buttons", async () => {
  const app = await openVoiceApp();
  // With the clock stopped a press does not wait for the moving level bars, so the clicks are rapid.
  app.clock!.pause();
  let started = 0;
  for (let i = 0; i < 10; i += 1) {
    await app.press("id:composer-mic-btn");
    await app.clock!.runFor(15);
    if (app.shows("id:voice-done")) {
      started += 1;
      await app.press("id:voice-done");
      await app.clock!.runFor(15);
    }
  }
  app.clock!.resume();
  expect(started).toBeGreaterThan(0);
  await app.waitUntil(() => !app.shows("id:voice-controls"), { timeout: 4000 });
  await app.waitFor("id:composer-mic-btn", { timeout: 3000 });
  await app.press("id:composer-mic-btn");
  await app.waitUntil(() => app.shows("id:voice-controls"), { timeout: 3000 });
  await hear(app, "连点十次后正常");
  await app.press("id:voice-done");
  await app.waitUntil(() => !app.shows("id:voice-controls"), { timeout: 3000 });
  expect(app.value("id:composer-input") ?? "").toContain("连点十次后正常");
});

test("finish() during asking leaves immediately instead of hanging in finishing", async () => {
  const fake = makeHangingSpeech();
  const editor = makeStubEditor();
  const voice = createVoiceInput({ editor, onProblem: () => {}, speech: fake.speech });
  await wait(0);
  voice.start();
  expect(voice.phase()).toBe("asking");
  expect(editor.editable()).toBe(false);

  voice.finish();
  expect(voice.phase()).toBe("off");
  expect(editor.editable()).toBe(true);
  expect(fake.counts.abort).toBe(1);
  expect(fake.counts.stop).toBe(0);
});

test("VoiceInput watchdog unfreezes UI when native SpeechSession hangs without emitting end", async () => {
  const fake = makeHangingSpeech();
  const editor = makeStubEditor();
  const voice = createVoiceInput({ editor, onProblem: () => {}, speech: fake.speech });
  await wait(0);
  voice.start();
  fake.emit("start");
  expect(voice.phase()).toBe("listening");

  voice.finish();
  expect(voice.phase()).toBe("finishing");
  expect(fake.counts.stop).toBe(1);

  // Wait just past FINISHING_TIMEOUT_MS (2500ms); watchdog must unfreeze back to "off".
  await wait(2700);
  expect(voice.phase()).toBe("off");
  expect(editor.editable()).toBe(true);
  expect(fake.counts.abort).toBe(1);
});
