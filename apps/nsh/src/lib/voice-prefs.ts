import { signal, Storage } from "nsh";
import { VOICE_CLOUD_TTS_PROVIDERS, type VoiceCloudTtsProvider } from "../../../../packages/shared/src/protocol/voice-wire";
import { t } from "../i18n";
import { STORAGE_KEYS } from "./storage-keys";

export const VOICE_PREFS_STORE = STORAGE_KEYS.VOICE_PREFS;

export type VoiceEnginePref = "auto" | "system" | (string & {});
export type VoiceLanguagePref = "zh-CN" | "en-US";
export type VoiceTriggerMode = "both" | "click" | "hold";
export type LocalSpeaker = `local:${string}`;
export type SpeakerPref = "auto" | "system" | VoiceCloudTtsProvider | LocalSpeaker;
export type TalkMode = "open" | "hold";

export const localModelOf = (speaker: string) => (speaker.startsWith("local:") ? speaker.slice("local:".length) || null : null);

export interface VoicePrefs {
  engine: VoiceEnginePref;
  language: VoiceLanguagePref;
  triggerMode: VoiceTriggerMode;
  soundCue: boolean;
  sounds: boolean;
  talkMode: TalkMode;
  speaker: SpeakerPref;
  voices: Partial<Record<SpeakerPref, string>>;
}

export const DEFAULT_VOICE_PREFS: VoicePrefs = {
  engine: "auto",
  language: "zh-CN",
  triggerMode: "both",
  soundCue: false,
  sounds: true,
  talkMode: "open",
  speaker: "auto",
  voices: {},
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

export const TALK_MODE_LABELS: Record<TalkMode, string> = {
  get open() { return t("voicePrefs.talkMode.open"); },
  get hold() { return t("voicePrefs.talkMode.hold"); },
};

export const TALK_MODE_ORDER: readonly TalkMode[] = ["open", "hold"];

const NAMED: readonly string[] = ["auto", "system", ...VOICE_CLOUD_TTS_PROVIDERS];
const isSpeaker = (value: unknown): value is SpeakerPref =>
  typeof value === "string" && (NAMED.includes(value) || localModelOf(value) !== null);

function parseVoices(raw: unknown): VoicePrefs["voices"] {
  if (!raw || typeof raw !== "object") return {};
  return Object.fromEntries(
    Object.entries(raw).filter(([speaker, voice]) => isSpeaker(speaker) && typeof voice === "string" && voice),
  );
}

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
    const sounds = typeof data.sounds === "boolean" ? data.sounds : DEFAULT_VOICE_PREFS.sounds;
    const talkMode: TalkMode = data.talkMode === "hold" ? "hold" : DEFAULT_VOICE_PREFS.talkMode;
    const speaker = isSpeaker(data.speaker) ? data.speaker : DEFAULT_VOICE_PREFS.speaker;
    return { engine, language, triggerMode, soundCue, sounds, talkMode, speaker, voices: parseVoices(data.voices) };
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
