import { signal } from "nsh";
import { expect, test } from "nsh/test";
import type { VoiceInput } from "../src/lib/voice-input";
import { createVoiceConversation, readyToSay } from "../src/lib/voice-conversation";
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
  const voice = {
    phase: () => (active() ? "listening" : "off"),
    active,
    heard: signal([]),
    start: () => active.set(true),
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
  } as unknown as VoiceInput;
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
