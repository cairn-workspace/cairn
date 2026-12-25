import { expect, test } from "nsh/test";
import { readyToSay } from "../src/lib/voice-conversation";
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
