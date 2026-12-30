import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { createVoiceConversation, type ConversationVoice, readyToSay } from "../src/lib/voice-conversation";
import { voiceUse } from "../src/lib/voice-sounds";

test("an answer is read aloud as soon as its opening sentences are written, not when all of it is", () => {
  expect(readyToSay("周五能好。")).toBeNull();
  expect(readyToSay("周五能好。付款页先改。登录页还")).toBeNull();
  expect(readyToSay("周五能好。付款页先改。登录页随后。下面是")).toBe("周五能好。付款页先改。登录页随后。");
  expect(readyToSay("好了。改了三处。看这里。\n```ts\nconst a = 1;")).toBeNull();
});

test("a conversation sounds once at its start and end, not at every turn", () => {
  expect(voiceUse(null, { talking: true, hearing: false })).toBeNull();
  expect(voiceUse(null, { talking: true, hearing: true })).toBe("talk");
  expect(voiceUse("talk", { talking: true, hearing: false })).toBe("talk");
  expect(voiceUse("talk", { talking: false, hearing: false })).toBeNull();
  expect(voiceUse("dictation", { talking: false, hearing: false })).toBeNull();
});

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

test("what is said before the last message has left waits for it, and the conversation goes on", async () => {
  const words = signal("");
  const sending = signal(false);
  const active = signal(false);
  const sent: string[] = [];
  const voice: ConversationVoice = {
    phase: () => (active() ? "listening" : "off"),
    active,
    heard: signal([]),
    start: () => active.set(true),
    finish: () => active.set(false),
    cancel: () => active.set(false),
    leave: () => active.set(false),
    hangUp: () => {},
    mute: () => {},
    level: () => 0,
    hearsOverSpeaker: () => false,
    finishAndSend: (send: () => void) => {
      active.set(false);
      send();
    },
  };
  const talk = createVoiceConversation({
    voice,
    words,
    sending,
    send: async () => {
      if (sending()) return;
      sent.push(words());
      words.set("");
    },
    stop: async () => {},
    running: () => false,
    reply: () => null,
    writing: () => "",
    host: () => null,
    onUnspoken: () => {},
  });
  talk.start();
  sending.set(true);
  words.set("先改登录页");
  talk.saidIt();
  await turn();
  expect([talk.phase(), sent]).toEqual(["thinking", []]);
  sending.set(false);
  await turn();
  await turn();
  expect([talk.phase(), sent]).toEqual(["thinking", ["先改登录页"]]);
  talk.end();
});

test("trailing ASR words after send succeeds do not kill the conversation; false return does", async () => {
  const words = signal("");
  const sending = signal(false);
  const active = signal(false);
  let nextResult: boolean = true;
  const voice: ConversationVoice = {
    phase: () => (active() ? "listening" : "off"),
    active,
    heard: signal([]),
    start: () => active.set(true),
    finish: () => active.set(false),
    cancel: () => active.set(false),
    leave: () => active.set(false),
    hangUp: () => {},
    mute: () => {},
    level: () => 0,
    hearsOverSpeaker: () => false,
    finishAndSend: (send: () => void) => {
      active.set(false);
      send();
    },
  };
  const talk = createVoiceConversation({
    voice,
    words,
    sending,
    send: async () => {
      // Simulate trailing ASR text arriving right after composer clears
      words.set("呃");
      return nextResult;
    },
    stop: async () => {},
    running: () => false,
    reply: () => null,
    writing: () => "",
    host: () => null,
    onUnspoken: () => {},
  });
  talk.start();
  words.set("先改登录页");
  talk.saidIt();
  await turn();
  await turn();
  expect(talk.phase()).toBe("thinking");
  talk.end();

  nextResult = false;
  talk.start();
  words.set("再试一次");
  talk.saidIt();
  await turn();
  await turn();
  expect(talk.phase()).toBe("off");
});

test("a reply arriving 2000ms after running drops still enters speaking instead of resetting to listening", async () => {
  const words = signal("");
  const sending = signal(false);
  const running = signal(false);
  const active = signal(false);
  const reply = signal<{ id: string; text: string } | null>(null);
  const voice: ConversationVoice = {
    phase: () => (active() ? "listening" : "off"),
    active,
    heard: signal([]),
    start: () => active.set(true),
    finish: () => active.set(false),
    cancel: () => active.set(false),
    leave: () => active.set(false),
    hangUp: () => {},
    mute: () => {},
    level: () => 0,
    hearsOverSpeaker: () => false,
    finishAndSend: (send: () => void) => {
      active.set(false);
      send();
    },
  };
  let enteredSpeaking = false;
  const talk = createVoiceConversation({
    voice,
    words,
    sending,
    send: async () => {
      words.set("");
      running.set(true);
      setTimeout(() => running.set(false), 50);
      setTimeout(() => reply.set({ id: "r-delayed", text: "两秒后依然播报。" }), 2000);
      return true;
    },
    stop: async () => {},
    running,
    reply,
    writing: () => "",
    host: () => ({ host: { id: "h", name: "local", url: "https://example.invalid", token: "t", source: "local-config" }, teamId: "t1" }),
    onUnspoken: () => {
      // On headless Linux CI with no audio/network, answer() enters "speaking",
      // fails immediately, invokes onUnspoken, and returns to "listening".
      enteredSpeaking = true;
    },
  });
  talk.start();
  words.set("什么时候好");
  talk.saidIt();
  await new Promise((r) => setTimeout(r, 1800));
  expect(talk.phase()).toBe("thinking");
  await new Promise((r) => setTimeout(r, 400));
  expect(talk.phase() === "speaking" || enteredSpeaking).toBe(true);
  talk.end();
});
