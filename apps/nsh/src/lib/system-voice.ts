import { SystemVoice } from "cairn/native";

export interface InstalledVoice {
  id: string;
  name: string;
  language: string;
  quality: number;
}

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
const HOME: Record<string, string> = { zh: "zh-CN", en: "en-US" };
const EVERYDAY: Record<string, RegExp> = { zh: /Tingting|\u5a77\u5a77|Huihui|Xiaoxiao/i, en: /Samantha|Zira|Aria/i };

const speaks = (voice: InstalledVoice, language: string) => voice.language.replace("_", "-").startsWith(`${language}-`);

export const languageOf = (text: string) => (CJK.test(text) ? "zh" : "en");

export function pickSystemVoice(voices: readonly InstalledVoice[], text: string, chosen: string | undefined): InstalledVoice | null {
  const language = languageOf(text);
  const fitting = voices.filter((voice) => speaks(voice, language));
  const wanted = fitting.find((voice) => voice.id === chosen);
  if (wanted) return wanted;
  const rank = (voice: InstalledVoice) =>
    (voice.language.replace("_", "-") === HOME[language] ? 100 : 0) + voice.quality * 10 + (EVERYDAY[language]!.test(voice.name) ? 1 : 0);
  return [...fitting].sort((a, b) => rank(b) - rank(a))[0] ?? null;
}

export function systemVoices(language: string): InstalledVoice[] {
  return SystemVoice.voices()
    .filter((voice) => speaks(voice, language))
    .sort((a, b) => b.quality - a.quality || a.name.localeCompare(b.name));
}

export const systemVoiceFor = (text: string, chosen: string | undefined) => pickSystemVoice(SystemVoice.voices(), text, chosen);

export const recordSystemVoice = (text: string, voice: InstalledVoice, path: string) => SystemVoice.record(text, voice.id, path);
