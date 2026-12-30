import { Speech, type SpeechSession } from "nsh-extra";
import type { RichEditorSession } from "nsh/base";
import { type App, expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../src/lib/storage-keys";
import { createVoiceInput } from "../src/lib/voice-input";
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

function makeStubEditor(): RichEditorSession & { editable: () => boolean } {
  let editable = true;
  return {
    selection: { anchor: 0, head: 0 },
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
  } as unknown as RichEditorSession & { editable: () => boolean };
}

function makeHangingSpeech(): {
  session: SpeechSession;
  emit: (event: string, payload?: unknown) => void;
  counts: { stop: number; abort: number };
} {
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  const counts = { stop: 0, abort: 0 };
  const session = {
    on(event: string, fn: (payload: unknown) => void) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return session;
    },
    stop() {
      counts.stop += 1;
      // Intentionally never emits "end" to reproduce the frozen native SpeechSession.
    },
    abort() {
      counts.abort += 1;
    },
  } as unknown as SpeechSession;
  return {
    session,
    counts,
    emit(event: string, payload?: unknown) {
      for (const fn of listeners.get(event) ?? []) fn(payload);
    },
  };
}

async function openVoiceApp() {
  const app = await open("../App.tsx", {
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
  for (let i = 0; i < 10; i += 1) {
    await app.press("id:composer-mic-btn");
    await wait(15);
    if (app.shows("id:voice-done")) {
      await app.press("id:voice-done");
      await wait(15);
    }
  }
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
  const origStart = Speech.start;
  const origAvailable = Speech.available;
  Speech.start = () => fake.session;
  Speech.available = async () => true;
  try {
    const editor = makeStubEditor();
    const voice = createVoiceInput({ editor, onProblem: () => {} });
    await wait(0);
    voice.start();
    expect(voice.phase()).toBe("asking");
    expect(editor.editable()).toBe(false);

    voice.finish();
    expect(voice.phase()).toBe("off");
    expect(editor.editable()).toBe(true);
    expect(fake.counts.abort).toBe(1);
    expect(fake.counts.stop).toBe(0);
  } finally {
    Speech.start = origStart;
    Speech.available = origAvailable;
  }
});

test("VoiceInput watchdog unfreezes UI when native SpeechSession hangs without emitting end", async () => {
  const fake = makeHangingSpeech();
  const origStart = Speech.start;
  const origAvailable = Speech.available;
  Speech.start = () => fake.session;
  Speech.available = async () => true;
  try {
    const editor = makeStubEditor();
    const voice = createVoiceInput({ editor, onProblem: () => {} });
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
  } finally {
    Speech.start = origStart;
    Speech.available = origAvailable;
  }
});
