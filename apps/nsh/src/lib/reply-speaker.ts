import { mkdir, unlink, writeFile } from "fs/promises";
import { AudioPlayer, signal, untracked } from "nsh";
import { homedir } from "os";
import type { VoiceCloudTtsProvider } from "../../../../packages/shared/src/protocol/voice-wire";
import { extractSpokenSummary } from "../../../../packages/shared/src/protocol/voice-summary";
import type { HostConfig } from "../api/types";
import { speakReply } from "../api/voice";
import { isSpokenId, spokenAnswers, spokenMessageId } from "./spoken-message";
import { recordSystemVoice, systemVoiceFor } from "./system-voice";
import { localModelOf, type SpeakerPref, voicePrefs } from "./voice-prefs";

export { isSpokenId, spokenAnswers, spokenMessageId };

const folder = () => `${homedir()}/.cairn/cache/voice`;
const EXTENSIONS: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/aac": "aac",
  "audio/mp4": "m4a",
};
const KEY_CHECK_MS = 8000;
const NO_SERVER_VOICE = new Set(["no_tts_backend", "local_model_not_installed"]);

export type Refusal = "failed" | "bad-key" | "no-scope" | "used-up";
export type Spoken = "spoken" | "unspoken" | "stopped" | Refusal;

const REFUSALS: Record<string, Refusal> = {
  cloud_auth_failed: "bad-key",
  cloud_key_scope: "no-scope",
  cloud_quota_used: "used-up",
};

interface Piece {
  sentence: string;
  path: Promise<string | null>;
}

let files = 0;
const newFile = (extension: string) => `${folder()}/${(files += 1)}.${extension}`;

const store = async (audio: string, mimeType: string) => {
  const path = newFile(EXTENSIONS[mimeType] ?? "mp3");
  await mkdir(folder(), { recursive: true });
  await writeFile(path, Uint8Array.from(atob(audio), (c) => c.charCodeAt(0)));
  return path;
};

async function readByServer(
  at: { host: HostConfig; teamId: string },
  text: string,
  speaker: SpeakerPref,
  alone: boolean,
  abortSignal: AbortSignal,
  onPiece: (piece: Piece) => void,
  onStandIn: () => void,
): Promise<"read" | "no-voice" | Refusal> {
  let outcome: "read" | "no-voice" | Refusal = "read";
  const { voices } = untracked(voicePrefs);
  const model = localModelOf(speaker);
  const voice = voices[speaker];
  const payload =
    speaker === "system"
      ? { text, useSystem: true, allowLocalFallback: true }
      : speaker === "auto"
        ? { text }
        : {
            text,
            ...(model
              ? { localModelId: model }
              : { provider: speaker as VoiceCloudTtsProvider, allowLocalFallback: !alone }),
            ...(voice ? { voice } : {}),
          };
  await speakReply(
    at.host,
    at.teamId,
    payload,
    (event) => {
      if (event.type === "audio") {
        if (event.backend === "local" && !model && speaker !== "auto" && speaker !== "system") onStandIn();
        onPiece({ sentence: event.sentence, path: store(event.audioBase64, event.mimeType).catch(() => null) });
      } else if (event.type === "error") {
        outcome = NO_SERVER_VOICE.has(event.code) ? "no-voice" : (REFUSALS[event.code] ?? "failed");
      }
    },
    abortSignal,
  ).catch(() => {
    outcome = "failed";
  });
  return outcome;
}

async function readBySystem(text: string, abortSignal: AbortSignal, onPiece: (piece: Piece) => void): Promise<void> {
  const chosen = untracked(voicePrefs).voices.system;
  await mkdir(folder(), { recursive: true }).catch(() => {});
  for (const sentence of extractSpokenSummary(text).chunks) {
    const voice = systemVoiceFor(sentence, chosen);
    if (!voice || abortSignal.aborted) return;
    const path = newFile("wav");
    const recorded = recordSystemVoice(sentence, voice, path).then((ok) => (ok ? path : null));
    onPiece({ sentence, path: recorded });
    await recorded;
  }
}

export async function refusedKey(
  at: { host: HostConfig; teamId: string },
  provider: VoiceCloudTtsProvider,
): Promise<"bad-key" | "no-scope" | null> {
  let refusal: Refusal | undefined;
  await speakReply(
    at.host,
    at.teamId,
    { text: "ok", provider, allowLocalFallback: false },
    (event) => {
      if (event.type === "error") refusal = REFUSALS[event.code];
    },
    AbortSignal.timeout(KEY_CHECK_MS),
  ).catch(() => {});
  return refusal === "bad-key" || refusal === "no-scope" ? refusal : null;
}

export function createReplySpeaker(input: {
  onSentence?: (sentence: string) => void;
  onProgress?: (part: number) => void;
  onStandIn?: () => void;
  onStateChange?: (speaking: boolean) => void;
} = {}) {
  const speaking = signal(false);
  let playingSince = 0;
  let current: { stop: () => void; pause: () => void; resume: () => void } | null = null;

  const setSpeaking = (value: boolean) => {
    speaking.set(value);
    input.onStateChange?.(value);
  };

  const say = async (
    at: { host: HostConfig; teamId: string } | null,
    text: string,
    only?: SpeakerPref,
  ): Promise<Spoken> => {
    const trimmed = text.trim();
    if (!trimmed) return "unspoken";
    const speaker = only ?? untracked(voicePrefs).speaker;
    current?.stop();
    const control = new AbortController();
    const pieces: Piece[] = [];
    let finished = false;
    let failed: Refusal | null = null;
    let paused = false;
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
      pause: () => {
        paused = true;
        player?.pause();
      },
      resume: () => {
        paused = false;
        playingSince = Date.now();
        void player?.play().catch(() => endPiece());
      },
    };
    current = mine;
    setSpeaking(true);

    const onPiece = (piece: Piece) => {
      pieces.push(piece);
      wake();
    };
    const read = async () => {
      if (speaker === "system") {
        await readBySystem(trimmed, control.signal, onPiece);
        return;
      }
      if (!at) {
        if (only !== undefined) {
          failed = "failed";
          return;
        }
        await readBySystem(trimmed, control.signal, onPiece);
        return;
      }
      const outcome = await readByServer(
        at,
        trimmed,
        speaker,
        only !== undefined,
        control.signal,
        onPiece,
        () => input.onStandIn?.(),
      );
      const canSystemFallback =
        only === undefined &&
        !control.signal.aborted &&
        (outcome === "no-voice" ||
          (speaker === "auto" && (outcome === "failed" || outcome === "used-up")));
      if (canSystemFallback) {
        await readBySystem(trimmed, control.signal, onPiece);
      } else if (outcome !== "read") {
        failed = outcome === "no-voice" ? "failed" : outcome;
      }
    };
    const reading = read()
      .catch(() => {
        failed = "failed";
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
          playing.on("progress", ({ currentTime, duration }) => {
            if (player === playing && duration > 0 && Number.isFinite(duration)) {
              input.onProgress?.(Math.min(1, currentTime / duration));
            }
          });
          playing.on("error", () => done());
          playingSince = Date.now();
          if (!paused) void playing.play().catch(() => done());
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
          input.onSentence?.(piece.sentence);
          await play(path).catch(() => {});
        }
        if (path) void unlink(path).catch(() => {});
      } else if (finished) break;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
    await reading;
    for (const left of pieces.slice(next)) {
      void left.path.then((path) => (path ? unlink(path) : undefined)).catch(() => {});
    }
    if (current === mine) {
      current = null;
      setSpeaking(false);
    }
    if (control.signal.aborted) return "stopped";
    if (failed) return failed;
    return said > 0 ? "spoken" : "unspoken";
  };

  return {
    say,
    playingSince: () => playingSince,
    stop: () => current?.stop(),
    pause: () => current?.pause(),
    resume: () => current?.resume(),
    speaking,
  };
}
