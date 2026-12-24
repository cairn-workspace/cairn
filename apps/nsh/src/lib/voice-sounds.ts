import { cleanup, effect, Sound, untracked } from "nsh";
import { voicePrefs } from "./voice-prefs";

const SOUNDS = {
  "dictation-start": "assets/sounds/dictation-start.wav",
  "dictation-end": "assets/sounds/dictation-end.wav",
  "talk-start": "assets/sounds/talk-start.wav",
  "talk-end": "assets/sounds/talk-end.wav",
} as const;

export type VoiceUse = "dictation" | "talk" | null;

export function voiceUse(now: VoiceUse, voice: { talking: boolean; hearing: boolean }): VoiceUse {
  if (voice.talking) return now === "talk" || voice.hearing ? "talk" : null;
  return voice.hearing ? "dictation" : null;
}

export function createVoiceSounds(input: { talking: () => boolean; hearing: () => boolean }) {
  const loaded = new Map<keyof typeof SOUNDS, Sound>();
  let gone = false;
  cleanup(() => {
    gone = true;
  });
  for (const [name, src] of Object.entries(SOUNDS) as [keyof typeof SOUNDS, string][]) {
    void Sound.load(src).then(
      (sound) => {
        if (!gone) loaded.set(name, sound);
      },
      () => {},
    );
  }
  const play = (name: keyof typeof SOUNDS) => {
    if (untracked(voicePrefs).sounds) loaded.get(name)?.play();
  };
  let use: VoiceUse = null;
  effect(() => {
    const next = voiceUse(use, { talking: input.talking(), hearing: input.hearing() });
    if (next === use) return;
    if (use) play(`${use}-end`);
    if (next) play(`${next}-start`);
    use = next;
  });
}
