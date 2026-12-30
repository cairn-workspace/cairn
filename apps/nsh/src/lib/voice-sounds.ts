import { cleanup, effect, Sound } from "nsh";
import dictationEndUrl from "../../assets/sounds/dictation-end.wav?url";
import dictationStartUrl from "../../assets/sounds/dictation-start.wav?url";
import talkEndUrl from "../../assets/sounds/talk-end.wav?url";
import talkStartUrl from "../../assets/sounds/talk-start.wav?url";

const SOUNDS = {
  "dictation-start": dictationStartUrl,
  "dictation-end": dictationEndUrl,
  "talk-start": talkStartUrl,
  "talk-end": talkEndUrl,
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
    loaded.get(name)?.play();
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
