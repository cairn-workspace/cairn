import { AudioPlayer } from "nsh";
import { mkdir, unlink, writeFile } from "fs/promises";
import { homedir } from "os";
import { speakReply } from "../api/http";
import type { HostConfig } from "../api/types";

const FOLDER = `${homedir()}/Library/Caches/dev.cairn.nsh/voice`;
const EXTENSIONS: Record<string, string> = { "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/aac": "aac", "audio/mp4": "m4a" };

export type Spoken = "spoken" | "unspoken" | "stopped";

interface Piece {
  sentence: string;
  path: Promise<string>;
}

export function createReplySpeaker(input: { onSentence: (sentence: string) => void }) {
  let stopCurrent: (() => void) | null = null;
  let files = 0;

  const store = async (audio: string, mimeType: string) => {
    files += 1;
    const path = `${FOLDER}/${files}.${EXTENSIONS[mimeType] ?? "mp3"}`;
    await mkdir(FOLDER, { recursive: true });
    await writeFile(path, Uint8Array.from(atob(audio), (c) => c.charCodeAt(0)));
    return path;
  };

  const say = async (host: HostConfig, teamId: string, text: string): Promise<Spoken> => {
    stopCurrent?.();
    const control = new AbortController();
    const pieces: Piece[] = [];
    let finished = false;
    let wake = () => {};
    let player: AudioPlayer | null = null;
    const stop = () => {
      control.abort();
      player?.pause();
      wake();
    };
    stopCurrent = stop;

    const reading = speakReply(
      host,
      teamId,
      text,
      (event) => {
        if (event.type === "audio") pieces.push({ sentence: event.sentence, path: store(event.audioBase64, event.mimeType) });
        wake();
      },
      control.signal,
    )
      .catch(() => {})
      .finally(() => {
        finished = true;
        wake();
      });

    const play = async (path: string) => {
      const playing = new AudioPlayer(`file://${path}`);
      player = playing;
      try {
        await new Promise<void>((done) => {
          wake = done;
          playing.on("end", done);
          playing.on("error", () => done());
          void playing.play().catch(() => done());
          if (control.signal.aborted) done();
        });
      } finally {
        player = null;
        playing.dispose();
        void unlink(path).catch(() => {});
      }
    };

    let said = 0;
    while (!control.signal.aborted) {
      const next = pieces[said];
      if (next) {
        said += 1;
        input.onSentence(next.sentence);
        await next.path.then(play).catch(() => {});
      } else if (finished) break;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
    await reading;
    if (stopCurrent === stop) stopCurrent = null;
    if (control.signal.aborted) return "stopped";
    return said > 0 ? "spoken" : "unspoken";
  };

  return { say, stop: () => stopCurrent?.() };
}
