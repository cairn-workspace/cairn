import { mkdir, unlink, writeFile } from "fs/promises";
import { AudioPlayer, signal, untracked } from "nsh";
import { homedir } from "os";
import type { VoiceCloudTtsProvider } from "../../../../packages/shared/src/protocol/voice-wire";
import { speakReply } from "../api/voice";
import type { HostConfig } from "../api/types";
import { isSpokenId, spokenAnswers, spokenMessageId } from "./spoken-message";
import { type TtsProviderPref, voicePrefs } from "./voice-prefs";

export { isSpokenId, spokenAnswers, spokenMessageId };

const FOLDER = `${homedir()}/.cairn/cache/voice`;
const EXTENSIONS: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/aac": "aac",
  "audio/mp4": "m4a",
};

export type SpokenOutcome = "spoken" | "unspoken" | "stopped" | "failed";

interface Piece {
  sentence: string;
  path: Promise<string | null>;
}

let seq = 0;
const nextFile = (ext: string) => `${FOLDER}/${(seq += 1)}.${ext}`;

async function writeTempAudio(audioBase64: string, mimeType: string): Promise<string> {
  const path = nextFile(EXTENSIONS[mimeType] ?? "mp3");
  await mkdir(FOLDER, { recursive: true });
  await writeFile(path, Uint8Array.from(atob(audioBase64), (c) => c.charCodeAt(0)));
  return path;
}

export function createReplySpeaker(options: {
  onSentence?: (sentence: string) => void;
  onStateChange?: (speaking: boolean) => void;
} = {}) {
  const speaking = signal(false);
  let active: { stop: () => void } | null = null;

  const setSpeaking = (value: boolean) => {
    speaking.set(value);
    options.onStateChange?.(value);
  };

  const say = async (
    at: { host: HostConfig; teamId: string },
    text: string,
    providerOverride?: TtsProviderPref,
  ): Promise<SpokenOutcome> => {
    const trimmed = text.trim();
    if (!trimmed) return "unspoken";
    active?.stop();
    const control = new AbortController();
    const pieces: Piece[] = [];
    let finished = false;
    let failed = false;
    let wake = () => {};
    let endPiece = () => {};
    let player: AudioPlayer | null = null;

    const mine = {
      stop: () => {
        control.abort();
        player?.pause();
        endPiece();
        wake();
      },
    };
    active = mine;
    setSpeaking(true);

    const provider = providerOverride ?? untracked(voicePrefs).ttsProvider;
    const payload =
      provider === "auto"
        ? { text: trimmed }
        : { text: trimmed, provider: provider as VoiceCloudTtsProvider, allowLocalFallback: true };

    const reading = speakReply(
      at.host,
      at.teamId,
      payload,
      (event) => {
        if (event.type === "audio") {
          pieces.push({
            sentence: event.sentence,
            path: writeTempAudio(event.audioBase64, event.mimeType).catch(() => null),
          });
          wake();
        } else if (event.type === "error") {
          failed = true;
        }
      },
      control.signal,
    )
      .catch(() => {
        failed = true;
      })
      .finally(() => {
        finished = true;
        wake();
      });

    const play = async (path: string) => {
      const playing = new AudioPlayer(`file://${path}`);
      player = playing;
      try {
        await new Promise<void>((done) => {
          endPiece = done;
          playing.on("end", done);
          playing.on("error", () => done());
          void playing.play().catch(() => done());
          if (control.signal.aborted) done();
        });
      } finally {
        player = null;
        playing.dispose();
      }
    };

    let said = 0;
    let next = 0;
    while (!control.signal.aborted) {
      const piece = pieces[next];
      if (piece) {
        next += 1;
        const path = await piece.path.catch(() => null);
        if (path && !control.signal.aborted) {
          said += 1;
          options.onSentence?.(piece.sentence);
          await play(path).catch(() => {});
        }
        if (path) void unlink(path).catch(() => {});
      } else if (finished) {
        break;
      } else {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }

    await reading;
    for (const left of pieces.slice(next)) {
      void left.path.then((path) => (path ? unlink(path) : undefined)).catch(() => {});
    }
    if (active === mine) {
      active = null;
      setSpeaking(false);
    }
    if (control.signal.aborted) return "stopped";
    if (failed && said === 0) return "failed";
    return said > 0 ? "spoken" : "unspoken";
  };

  return {
    say,
    stop: () => active?.stop(),
    speaking,
  };
}
