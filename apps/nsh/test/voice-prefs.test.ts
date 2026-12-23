import { expect, test } from "nsh/test";
import {
  DEFAULT_VOICE_PREFS,
  mergeVoiceHints,
  parseVoicePrefs,
  resolveVoiceLanguage,
  VOICE_ENGINE_LABELS,
  VOICE_LANGUAGE_LABELS,
  VOICE_TRIGGER_LABELS,
} from "../src/lib/voice-prefs";

test("parseVoicePrefs falls back to defaults on invalid input and preserves valid fields", () => {
  expect(parseVoicePrefs(null)).toEqual(DEFAULT_VOICE_PREFS);
  expect(parseVoicePrefs("not-json")).toEqual(DEFAULT_VOICE_PREFS);
  expect(
    parseVoicePrefs(
      JSON.stringify({
        engine: "qwen3-asr",
        language: "en-US",
        triggerMode: "hold",
        soundCue: false,
        customVocabulary: "Cairn Control, Qwen3-ASR\nPlaywright",
      }),
    ),
  ).toEqual({
    engine: "qwen3-asr",
    language: "en-US",
    triggerMode: "hold",
    soundCue: false,
    customVocabulary: "Cairn Control, Qwen3-ASR\nPlaywright",
  });
  expect(parseVoicePrefs('{"engine":"unknown","language":"fr","triggerMode":"shake","soundCue":"yes"}')).toEqual(
    DEFAULT_VOICE_PREFS,
  );
});

test("mergeVoiceHints deduplicates custom vocabulary and auto-synced names", () => {
  expect(mergeVoiceHints(["Cairn Control", "Studio-Mac"], "cairn control, Qwen3-ASR\nPlaywright,  ")).toEqual([
    "Cairn Control",
    "Studio-Mac",
    "Qwen3-ASR",
    "Playwright",
  ]);
});

test("resolveVoiceLanguage and option labels match Hex-style voice settings", () => {
  expect(resolveVoiceLanguage("zh-en")).toBe("zh-CN");
  expect(resolveVoiceLanguage("zh-CN")).toBe("zh-CN");
  expect(resolveVoiceLanguage("en-US")).toBe("en-US");
  expect(VOICE_ENGINE_LABELS.auto).toContain("自动");
  expect(VOICE_LANGUAGE_LABELS["zh-en"]).toContain("中英混说");
  expect(VOICE_TRIGGER_LABELS.both).toContain("按住");
});
