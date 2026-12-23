import { platform, signal, untracked } from "nsh";
import { insertContentAt, type RichEditorSession, type RichNodeJSON, setTextSelection } from "nsh/base";
import { Microphone } from "cairn/native";
import { Speech, type SpeechErrorCode, type SpeechSession } from "nsh-extra";

export const VOICE_LANGUAGE = "zh-CN";

export type VoicePhase = "off" | "asking" | "listening" | "finishing";

export interface VoiceProblem {
  message: string;
  settings?: boolean;
}

const LATIN = /[A-Za-z0-9]/;

const PROBLEMS: Record<SpeechErrorCode, VoiceProblem> = {
  "not-allowed": { message: "请先允许 Cairn 使用麦克风和语音识别", settings: true },
  "no-speech": { message: "没有听到说话声，请检查麦克风后再试" },
  "audio-capture": { message: "没有可用的麦克风，请接上或换一个后再试" },
  network: { message: "语音识别连不上网络，请检查网络后再试" },
  "language-not-supported": { message: "这台电脑的语音识别不支持中文" },
  unavailable: { message: "系统的语音识别现在用不了，请在系统设置里打开听写" },
  failed: { message: "语音识别中断了，请再试一次" },
};

export const voiceProblem = (code: SpeechErrorCode): VoiceProblem => PROBLEMS[code];

export const clockText = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

export function createVoiceInput(input: { editor: RichEditorSession; onProblem: (problem: VoiceProblem) => void }) {
  const phase = signal<VoicePhase>("off");
  const seconds = signal(0);
  const available = signal(platform.os === "macos");
  void Speech.available().then((yes) => available.set(yes));

  let session: SpeechSession | null = null;
  let ticking: ReturnType<typeof setInterval> | undefined;
  let place = { from: 0, to: 0 };
  let before: { doc: RichNodeJSON; from: number; to: number } | null = null;
  let lead = "";
  let size = 0;

  const docSize = () => input.editor.characters("nodeSize");

  const write = (text: string) => {
    const previous = docSize();
    if (!input.editor.run(insertContentAt(place, [{ type: "text", text: (LATIN.test(text[0]!) ? lead : "") + text }]))) return;
    place = { from: place.from, to: place.to + docSize() - previous };
    size = docSize();
  };

  const close = () => {
    session = null;
    clearInterval(ticking);
    phase.set("off");
    input.editor.setEditable(true);
    input.editor.focus();
  };

  const start = () => {
    if (session || !untracked(available)) return;
    if (!Microphone.present()) return input.onProblem(voiceProblem("audio-capture"));
    const { anchor = 0, head = docSize() } = input.editor.selection;
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    place = { from, to };
    before = { doc: input.editor.doc, from, to };
    lead = from > 1 && LATIN.test(input.editor.textBetween(from - 1, from)) ? " " : "";
    size = docSize();
    seconds.set(0);
    phase.set("asking");
    input.editor.setEditable(false);
    const mine = Speech.start({ lang: VOICE_LANGUAGE, interim: true });
    session = mine;
    mine.on("start", () => {
      if (session !== mine) return;
      if (untracked(phase) === "asking") phase.set("listening");
      ticking = setInterval(() => seconds.update((n) => n + 1), 1000);
    });
    mine.on("result", ({ text }) => {
      if (session !== mine || !text) return;
      if (docSize() !== size) return leave();
      write(text);
    });
    mine.on("end", ({ error }) => {
      if (session !== mine) return;
      close();
      if (error) input.onProblem(voiceProblem(error));
    });
  };

  const finish = () => {
    if (!session) return;
    phase.set("finishing");
    session.stop();
  };

  const leave = () => {
    const mine = session;
    if (!mine) return;
    close();
    mine.abort();
  };

  const cancel = () => {
    if (!session) return;
    if (before && docSize() === size) {
      input.editor.setContent(before.doc);
      input.editor.run(setTextSelection(before.from, before.to));
    }
    leave();
  };

  return { phase, seconds, available, active: () => phase() !== "off", start, finish, cancel, leave, toggle: () => (session ? finish() : start()) };
}

export type VoiceInput = ReturnType<typeof createVoiceInput>;
