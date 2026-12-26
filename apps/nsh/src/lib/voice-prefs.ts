import { signal, Storage } from "nsh";
import { VOICE_CLOUD_TTS_PROVIDERS, type VoiceCloudTtsProvider } from "../../../../packages/shared/src/protocol/voice-wire";
import { t } from "../i18n";
import { STORAGE_KEYS } from "./storage-keys";

export const VOICE_PREFS_STORE = STORAGE_KEYS.VOICE_PREFS;

export type VoiceEnginePref = "auto" | "system" | (string & {});
export type VoiceLanguagePref = "zh-CN" | "en-US";
export type VoiceTriggerMode = "both" | "click" | "hold";
export type TtsProviderPref = "auto" | VoiceCloudTtsProvider;

export interface VoicePrefs {
  engine: VoiceEnginePref;
  language: VoiceLanguagePref;
  triggerMode: VoiceTriggerMode;
  soundCue: boolean;
  ttsEnabled: boolean;
  ttsProvider: TtsProviderPref;
}

export const DEFAULT_VOICE_PREFS: VoicePrefs = {
  engine: "auto",
  language: "zh-CN",
  triggerMode: "both",
  soundCue: false,
  ttsEnabled: false,
  ttsProvider: "auto",
};

export const VOICE_LANGUAGE_LABELS: Record<VoiceLanguagePref, string> = {
  get "zh-CN"() { return t("voicePrefs.lang.zh"); },
  "en-US": "English",
};

export const VOICE_LANGUAGE_ORDER: readonly VoiceLanguagePref[] = ["zh-CN", "en-US"];

export const VOICE_TRIGGER_LABELS: Record<VoiceTriggerMode, string> = {
  get both() { return t("voicePrefs.trigger.both"); },
  get click() { return t("voicePrefs.trigger.click"); },
  get hold() { return t("voicePrefs.trigger.hold"); },
};

export const VOICE_TRIGGER_ORDER: readonly VoiceTriggerMode[] = ["both", "click", "hold"];

export function parseVoicePrefs(raw: string | null): VoicePrefs {
  if (!raw) return { ...DEFAULT_VOICE_PREFS };
  try {
    const data = JSON.parse(raw) as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return { ...DEFAULT_VOICE_PREFS };
    const engine =
      typeof data.engine === "string" && data.engine
        ? data.engine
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
    const ttsEnabled = typeof data.ttsEnabled === "boolean" ? data.ttsEnabled : DEFAULT_VOICE_PREFS.ttsEnabled;
    const ttsProvider =
      typeof data.ttsProvider === "string" &&
      (data.ttsProvider === "auto" || (VOICE_CLOUD_TTS_PROVIDERS as readonly string[]).includes(data.ttsProvider))
        ? (data.ttsProvider as TtsProviderPref)
        : DEFAULT_VOICE_PREFS.ttsProvider;
    return { engine, language, triggerMode, soundCue, ttsEnabled, ttsProvider };
  } catch {
    return { ...DEFAULT_VOICE_PREFS };
  }
}

export const voicePrefs = signal<VoicePrefs>({ ...DEFAULT_VOICE_PREFS });

export async function loadVoicePrefs(): Promise<void> {
  const raw = await Storage.getItem(VOICE_PREFS_STORE).catch(() => null);
  voicePrefs.set(parseVoicePrefs(raw));
}

export function updateVoicePrefs(patch: Partial<VoicePrefs>): void {
  const next: VoicePrefs = { ...voicePrefs(), ...patch };
  voicePrefs.set(next);
  void Storage.setItem(VOICE_PREFS_STORE, JSON.stringify(next)).catch(() => {});
}
