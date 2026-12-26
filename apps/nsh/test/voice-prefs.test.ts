import { expect, test } from "nsh/test";
import { DEFAULT_VOICE_PREFS, parseVoicePrefs } from "../src/lib/voice-prefs";

test("parseVoicePrefs falls back to defaults on invalid input and preserves valid fields", () => {
  expect(parseVoicePrefs(null)).toEqual(DEFAULT_VOICE_PREFS);
  expect(parseVoicePrefs("not-json")).toEqual(DEFAULT_VOICE_PREFS);
  const saved = { engine: "qwen3-asr-0.6b", language: "en-US", triggerMode: "hold", soundCue: true } as const;
  expect(parseVoicePrefs(JSON.stringify(saved))).toEqual({ ...DEFAULT_VOICE_PREFS, ...saved });
  expect(parseVoicePrefs('{"engine":7,"language":"zh-en","triggerMode":"shake","soundCue":"yes"}')).toEqual(DEFAULT_VOICE_PREFS);
});
