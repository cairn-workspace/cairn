import { expect, test } from "nsh/test";
import {
  extractLearnedCorrections,
  mergeVocabLists,
  parseVoiceVocab,
} from "../src/lib/voice-vocab";

test("extractLearnedCorrections learns proper nouns, English terms, and code tokens fixed before sending", () => {
  expect(
    extractLearnedCorrections(
      "帮我把 can control 的 queen asr 和 play right 测试跑完",
      "帮我把 Cairn Control 的 Qwen3-ASR 和 Playwright 测试跑完",
    ),
  ).toEqual(["Cairn", "Control", "Qwen3-ASR", "Playwright"]);

  expect(
    extractLearnedCorrections(
      "打开 set things 页面",
      "打开 SettingsWindow 页面",
    ),
  ).toEqual(["SettingsWindow"]);

  expect(extractLearnedCorrections("今天天气不错", "今天天气不错。")).toEqual([]);
});

test("parseVoiceVocab and mergeVocabLists preserve autoLearn and deduplicate entries", () => {
  expect(parseVoiceVocab(null)).toEqual({ autoLearn: true, learned: [] });
  expect(
    parseVoiceVocab(JSON.stringify({ autoLearn: false, learned: ["Cairn", "cairn", "Qwen3-ASR", "  "] })),
  ).toEqual({ autoLearn: false, learned: ["Cairn", "Qwen3-ASR"] });
  expect(mergeVocabLists(["Cairn Control", "Studio-Mac"], ["cairn control", "Qwen3-ASR"])).toEqual([
    "Cairn Control",
    "Studio-Mac",
    "Qwen3-ASR",
  ]);
});
