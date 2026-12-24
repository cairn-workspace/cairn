import { expect, test } from "nsh/test";
import { DEFAULT_VOICE_PREFS, parseVoicePrefs } from "../src/lib/voice-prefs";

test("parseVoicePrefs falls back to defaults on invalid input and preserves valid fields", () => {
  expect(parseVoicePrefs(null)).toEqual(DEFAULT_VOICE_PREFS);
  expect(parseVoicePrefs("not-json")).toEqual(DEFAULT_VOICE_PREFS);
  const saved = { engine: "qwen3-asr-0.6b", language: "en-US", triggerMode: "hold", sounds: false, talkMode: "hold", speaker: "local:matcha-zh-en", voices: { system: "tingting", "local:kokoro-zh-en": "58" } } as const;
  expect(parseVoicePrefs(JSON.stringify(saved))).toEqual(saved);
  expect(parseVoicePrefs('{"speaker":"openai","voices":{"openai":"coral"}}')).toEqual(DEFAULT_VOICE_PREFS);
  expect(parseVoicePrefs('{"engine":7,"language":"zh-en","triggerMode":"shake","sounds":"yes","talkMode":"shout","speaker":"parrot","voices":{"parrot":"x","system":1}}')).toEqual(DEFAULT_VOICE_PREFS);
});
