import { signal, Storage } from "nsh";

export const VOICE_PREFS_KEY = "cairn.voice.prefs.v1";

export type VoiceEnginePref = "auto" | "qwen3-asr" | "whisper-turbo" | "system";
export type VoiceLanguagePref = "zh-en" | "zh-CN" | "en-US";
export type VoiceTriggerMode = "both" | "click" | "hold";

export interface VoicePrefs {
  engine: VoiceEnginePref;
  language: VoiceLanguagePref;
  triggerMode: VoiceTriggerMode;
  soundCue: boolean;
  customVocabulary: string;
}

export const DEFAULT_VOICE_PREFS: VoicePrefs = {
  engine: "auto",
  language: "zh-en",
  triggerMode: "both",
  soundCue: false,
  customVocabulary: "",
};

export const VOICE_ENGINE_LABELS: Record<VoiceEnginePref, string> = {
  auto: "自动（优先执行机）",
  "qwen3-asr": "Qwen3-ASR 0.6B（中英混说）",
  "whisper-turbo": "Whisper large-v3-turbo",
  system: "macOS 系统语音识别",
};

export const VOICE_ENGINE_ORDER: readonly VoiceEnginePref[] = ["auto", "qwen3-asr", "whisper-turbo", "system"];

export const VOICE_LANGUAGE_LABELS: Record<VoiceLanguagePref, string> = {
  "zh-en": "中英混说",
  "zh-CN": "简体中文",
  "en-US": "English",
};

export const VOICE_LANGUAGE_ORDER: readonly VoiceLanguagePref[] = ["zh-en", "zh-CN", "en-US"];

export const VOICE_TRIGGER_LABELS: Record<VoiceTriggerMode, string> = {
  both: "点击或按住说话",
  click: "仅点击切换",
  hold: "仅按住说话",
};

export const VOICE_TRIGGER_ORDER: readonly VoiceTriggerMode[] = ["both", "click", "hold"];

export function parseVoicePrefs(raw: string | null): VoicePrefs {
  if (!raw) return { ...DEFAULT_VOICE_PREFS };
  try {
    const data = JSON.parse(raw) as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return { ...DEFAULT_VOICE_PREFS };
    const engine =
      typeof data.engine === "string" && data.engine in VOICE_ENGINE_LABELS
        ? (data.engine as VoiceEnginePref)
        : DEFAULT_VOICE_PREFS.engine;
    const language =
      typeof data.language === "string" && data.language in VOICE_LANGUAGE_LABELS
        ? (data.language as VoiceLanguagePref)
        : DEFAULT_VOICE_PREFS.language;
    const triggerMode =
      typeof data.triggerMode === "string" && data.triggerMode in VOICE_TRIGGER_LABELS
        ? (data.triggerMode as VoiceTriggerMode)
        : DEFAULT_VOICE_PREFS.triggerMode;
    const soundCue = typeof data.soundCue === "boolean" ? data.soundCue : DEFAULT_VOICE_PREFS.soundCue;
    const customVocabulary =
      typeof data.customVocabulary === "string" ? data.customVocabulary : DEFAULT_VOICE_PREFS.customVocabulary;
    return { engine, language, triggerMode, soundCue, customVocabulary };
  } catch {
    return { ...DEFAULT_VOICE_PREFS };
  }
}

export function resolveVoiceLanguage(pref: VoiceLanguagePref): string {
  return pref === "en-US" ? "en-US" : "zh-CN";
}

export function mergeVoiceHints(autoHints: readonly string[], customVocabulary: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  for (const hint of autoHints) add(hint);
  for (const part of customVocabulary.split(/[,，\n]/)) add(part);
  return out;
}

export const voicePrefs = signal<VoicePrefs>({ ...DEFAULT_VOICE_PREFS });

export async function loadVoicePrefs(): Promise<void> {
  const raw = await Storage.getItem(VOICE_PREFS_KEY).catch(() => null);
  voicePrefs.set(parseVoicePrefs(raw));
}

export function updateVoicePrefs(patch: Partial<VoicePrefs>): void {
  const next: VoicePrefs = { ...voicePrefs(), ...patch };
  voicePrefs.set(next);
  void Storage.setItem(VOICE_PREFS_KEY, JSON.stringify(next)).catch(() => {});
}
