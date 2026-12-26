import { expect, test } from "nsh/test";
import { pickSystemVoice } from "../src/lib/system-voice";

const voice = (id: string, language: string, quality = 1, name = id) => ({ id, name, language, quality });
const VOICES = [
  voice("eddy", "zh-CN"),
  voice("tingting", "zh-CN", 1, "Tingting"),
  voice("meijia", "zh-TW", 1),
  voice("sam", "en-US", 1, "Samantha"),
  voice("ava", "en-US", 3),
  voice("de", "de-DE", 3),
];

test("each sentence gets a voice of its own language, the best one installed", () => {
  expect(pickSystemVoice(VOICES, "周五能好。", undefined)?.id).toBe("tingting");
  expect(pickSystemVoice(VOICES, "Done by Friday.", undefined)?.id).toBe("ava");
  expect(pickSystemVoice([voice("de", "de-DE")], "周五能好。", undefined)).toBeNull();
});

test("the voice picked is used wherever it speaks the language", () => {
  expect(pickSystemVoice(VOICES, "周五能好。", "eddy")?.id).toBe("eddy");
  expect(pickSystemVoice(VOICES, "Done by Friday.", "eddy")?.id).toBe("ava");
});
