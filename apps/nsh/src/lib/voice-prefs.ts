import { signal, Storage } from "nsh";
import type { VoiceCloudTtsProvider, VoiceEnginePref, VoiceLanguagePref } from "../../../../packages/shared/src/protocol/voice-wire";
import { VOICE_CLOUD_TTS_PROVIDERS } from "../../../../packages/shared/src/protocol/voice-wire";
import { t } from "../i18n";
import { STORAGE_KEYS } from "./storage-keys";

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
  "zh-CN": "中文",
  "en-US": "English",
  auto: "自动",
};

export const VOICE_LANGUAGE_ORDER: readonly VoiceLanguagePref[] = ["zh-CN", "en-US", "auto"];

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

const NAMED_SPEAKERS: readonly string[] = ["auto", "system", ...VOICE_CLOUD_TTS_PROVIDERS];
const isSpeaker = (value: unknown): value is SpeakerPref =>
  typeof value === "string" && (NAMED_SPEAKERS.includes(value) || localModelOf(value) !== null);

function parseVoices(raw: unknown): VoicePrefs["voices"] {
  if (!raw || typeof raw !== "object") return {};
  return Object.fromEntries(
    Object.entries(raw).filter(([speaker, voice]) => isSpeaker(speaker) && typeof voice === "string" && Boolean(voice)),
  );
}

export function parseVoicePrefs(raw: string | null): VoicePrefs {
  if (!raw) return { ...DEFAULT_VOICE_PREFS };
  try {
    const data = JSON.parse(raw) as Partial<VoicePrefs>;
    const engine: VoiceEnginePref =
      data.engine === "local" || data.engine === "native" || data.engine === "auto" ? data.engine : DEFAULT_VOICE_PREFS.engine;
    const language: VoiceLanguagePref =
      data.language === "zh-CN" || data.language === "en-US" || data.language === "auto"
        ? data.language
        : DEFAULT_VOICE_PREFS.language;
    const triggerMode: VoiceTriggerMode =
      data.triggerMode === "both" || data.triggerMode === "click" || data.triggerMode === "hold"
        ? data.triggerMode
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
let loaded = false;

export async function loadVoicePrefs(): Promise<VoicePrefs> {
  if (loaded) return voicePrefs();
  loaded = true;
  const raw = await Storage.getItem(STORAGE_KEYS.VOICE_PREFS).catch(() => null);
  const parsed = parseVoicePrefs(raw);
  voicePrefs.set(parsed);
  return parsed;
}

export function updateVoicePrefs(patch: Partial<VoicePrefs>): VoicePrefs {
  const next: VoicePrefs = { ...voicePrefs(), ...patch };
  voicePrefs.set(next);
  void Storage.setItem(STORAGE_KEYS.VOICE_PREFS, JSON.stringify(next)).catch(() => {});
  return next;
}
