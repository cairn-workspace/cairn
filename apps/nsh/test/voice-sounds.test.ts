import { expect, test } from "nsh/test";
import { VOICE_SOUND_ASSETS, voiceUse } from "../src/lib/voice-sounds";

test("voice sound asset map covers dictation and talk start/end cues", () => {
  expect(VOICE_SOUND_ASSETS).toEqual({
    "dictation-start": "assets/sounds/dictation-start.wav",
    "dictation-end": "assets/sounds/dictation-end.wav",
    "talk-start": "assets/sounds/talk-start.wav",
    "talk-end": "assets/sounds/talk-end.wav",
  });
});

test("voiceUse maps dictation and talk start/end transitions cleanly", () => {
  expect(voiceUse(null, { talking: false, hearing: false })).toBeNull();
  expect(voiceUse(null, { talking: false, hearing: true })).toBe("dictation");
  expect(voiceUse("dictation", { talking: false, hearing: false })).toBeNull();
  expect(voiceUse(null, { talking: true, hearing: true })).toBe("talk");
  expect(voiceUse("talk", { talking: true, hearing: false })).toBe("talk");
  expect(voiceUse("talk", { talking: false, hearing: false })).toBeNull();
});
