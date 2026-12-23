import { platform, signal, untracked } from "nsh";
import { insertContentAt, type RichEditorSession, type RichNodeJSON, setTextSelection } from "nsh/base";
import { Microphone } from "cairn/native";
import { Speech, type SpeechErrorCode, type SpeechSession } from "nsh-extra";
import { connect as wsConnect, type WebSocketConnection } from "websocket";
import { requestTranscribeSession } from "../api/http";
import type { CairnMachine, HostConfig, TranscribeSessionResponse } from "../api/types";
import { isNoCapableRunnerError } from "./request-error";
import {
  resolveVoiceLanguage,
  updateVoicePrefs,
  VOICE_ENGINE_LABELS,
  VOICE_ENGINE_ORDER,
  type VoiceEnginePref,
  voicePrefs,
} from "./voice-prefs";

export const VOICE_LANGUAGE = "zh-CN";
export const BAR_MS = 50;
const BARS_KEPT = 240;

export interface HeardLevel {
  at: number;
  level: number;
}

export type VoicePhase = "off" | "asking" | "listening" | "finishing";

export type VoiceSource = "system" | "runner";

export interface VoiceProblem {
  message: string;
  settings?: boolean;
}

export interface VoiceFallbackPrompt {
  title: string;
  detail: string;
  canUseSystemSpeech: boolean;
}

export interface SelectedTranscribeRunner {
  id: string;
  displayName: string;
  model?: string;
}

export interface RunnerAudioCapture {
  start(handlers: { onPcm: (chunk: Uint8Array) => void; onLevel: (level: number) => void }): Promise<void>;
  stop(): Promise<void> | void;
  abort(): void;
}

export interface TranscribeSocketLike {
  send(data: string | Uint8Array): void;
  close(): void;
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

export function hearLevel(heard: readonly HeardLevel[], elapsedMs: number, level: number): readonly HeardLevel[] {
  const last = heard[heard.length - 1]?.at ?? -1;
  const due = Math.floor(elapsedMs / BAR_MS);
  if (due <= last) return heard;
  const first = Math.max(last + 1, due - BARS_KEPT + 1);
  const next = Array.from({ length: due - first + 1 }, (_, i) => ({ at: first + i, level }));
  return [...heard, ...next].slice(-BARS_KEPT);
}

export function selectTranscribeRunner(
  machines: readonly CairnMachine[] | undefined,
  preferredEngine: VoiceEnginePref = "auto",
): SelectedTranscribeRunner | null {
  if (preferredEngine === "system") return null;
  if (!machines || machines.length === 0) return null;
  const eligible = machines.filter(
    (m) =>
      m.online === true &&
      m.capabilities?.transcribe?.supported === true &&
      m.capabilities.transcribe.available !== false,
  );
  if (eligible.length === 0) return null;
  eligible.sort((a, b) => {
    const aModel = (a.capabilities?.transcribe?.model ?? "").toLowerCase();
    const bModel = (b.capabilities?.transcribe?.model ?? "").toLowerCase();
    if (preferredEngine !== "auto") {
      const aMatch = aModel.includes(preferredEngine) ? 1 : 0;
      const bMatch = bModel.includes(preferredEngine) ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
    }
    const aStream = a.capabilities?.transcribe?.streaming === true ? 1 : 0;
    const bStream = b.capabilities?.transcribe?.streaming === true ? 1 : 0;
    return bStream - aStream;
  });
  const chosen = eligible[0];
  if (!chosen) return null;
  const displayName =
    chosen.capabilities?.computerName?.trim() ||
    chosen.name?.trim() ||
    chosen.capabilities?.hostname?.trim() ||
    chosen.hostname?.trim() ||
    "Runner";
  return {
    id: chosen.id,
    displayName,
    ...(chosen.capabilities?.transcribe?.model ? { model: chosen.capabilities.transcribe.model } : {}),
  };
}

export function voiceEngineReady(machines: readonly CairnMachine[], engine: VoiceEnginePref): boolean {
  if (engine === "auto" || engine === "system") return true;
  return selectTranscribeRunner(machines, engine)?.model?.toLowerCase().includes(engine) === true;
}

export function voiceEngineItems(machines: readonly CairnMachine[]) {
  return VOICE_ENGINE_ORDER.map((id) => {
    const ready = voiceEngineReady(machines, id);
    return {
      label: ready ? VOICE_ENGINE_LABELS[id] : `${VOICE_ENGINE_LABELS[id]}（执行机未安装）`,
      checked: voicePrefs().engine === id,
      disabled: !ready,
      onSelect: () => updateVoicePrefs({ engine: id }),
    };
  });
}

export function runnerTranscribeWsUrl(host: HostConfig, wsPath: string): string {
  return `${host.url.replace(/^http/i, "ws").replace(/\/+$/, "")}${wsPath}`;
}

export type RunnerFrame =
  | { type: "ready" }
  | { type: "partial"; stable: string; tentative: string }
  | { type: "final"; text: string }
  | { type: "error"; code: string; message: string };

export function parseRunnerFrame(raw: string): RunnerFrame | null {
  try {
    const data = JSON.parse(raw) as Record<string, unknown> | null;
    if (!data || typeof data.type !== "string") return null;
    if (data.type === "ready") return { type: "ready" };
    if (data.type === "partial" && typeof data.stable === "string" && typeof data.tentative === "string") {
      return { type: "partial", stable: data.stable, tentative: data.tentative };
    }
    if (data.type === "final" && typeof data.text === "string") {
      return { type: "final", text: data.text };
    }
    if (data.type === "error" && typeof data.code === "string") {
      return { type: "error", code: data.code, message: typeof data.message === "string" ? data.message : "" };
    }
    return null;
  } catch {
    return null;
  }
}

export function createVoiceInput(input: {
  editor: RichEditorSession;
  onProblem: (problem: VoiceProblem) => void;
  host?: () => HostConfig | null;
  teamId?: () => string | undefined;
  machines?: () => readonly CairnMachine[];
  audioCapture?: RunnerAudioCapture;
  requestSession?: (host: HostConfig, teamId: string, language: string) => Promise<TranscribeSessionResponse>;
  connectSocket?: (
    url: string,
    protocols: string[],
    handlers: { onText: (text: string) => void; onClose: () => void; onError: () => void },
  ) => TranscribeSocketLike;
}) {
  const phase = signal<VoicePhase>("off");
  const seconds = signal(0);
  const heard = signal<readonly HeardLevel[]>([]);
  const source = signal<VoiceSource>("system");
  const machineName = signal<string | null>(null);
  const fallback = signal<VoiceFallbackPrompt | null>(null);
  const partialStable = signal("");
  const partialTentative = signal("");
  const available = signal(platform.os === "macos");
  void Speech.available().then((yes) => available.set(yes));

  let session: SpeechSession | null = null;
  let runnerSocket: TranscribeSocketLike | null = null;
  let runnerActive = false;
  let runnerToken = 0;
  let ticking: ReturnType<typeof setInterval> | undefined;
  let waveTimer: ReturnType<typeof setInterval> | undefined;
  let runnerLevel = 0;
  let pendingSendAfterEnd: (() => void) | null = null;
  let lastVoiceText: string | null = null;
  let place = { from: 0, to: 0 };
  let before: { doc: RichNodeJSON; from: number; to: number } | null = null;
  let lead = "";
  let size = 0;

  const docSize = () => input.editor.characters("nodeSize");

  const startHearing = (readLevel: () => number) => {
    const began = Date.now();
    heard.set([]);
    waveTimer = setInterval(() => heard.update((bars) => hearLevel(bars, Date.now() - began, readLevel())), BAR_MS / 2);
  };

  const stopHearing = () => {
    if (waveTimer === undefined) return;
    clearInterval(waveTimer);
    waveTimer = undefined;
    Microphone.rest();
  };

  const captureSpan = () => {
    const { anchor = 0, head = docSize() } = input.editor.selection;
    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    place = { from, to };
    before = { doc: input.editor.doc, from, to };
    lead = from > 1 && LATIN.test(input.editor.textBetween(from - 1, from)) ? " " : "";
    size = docSize();
  };

  const write = (text: string) => {
    const previous = docSize();
    if (!input.editor.run(insertContentAt(place, [{ type: "text", text: (LATIN.test(text[0] ?? "") ? lead : "") + text }]))) return;
    place = { from: place.from, to: place.to + docSize() - previous };
    size = docSize();
    lastVoiceText = text;
  };

  const close = (runPendingSend = false) => {
    const sendCb = runPendingSend ? pendingSendAfterEnd : null;
    pendingSendAfterEnd = null;
    session = null;
    runnerSocket = null;
    runnerActive = false;
    runnerToken += 1;
    clearInterval(ticking);
    ticking = undefined;
    stopHearing();
    partialStable.set("");
    partialTentative.set("");
    machineName.set(null);
    source.set("system");
    phase.set("off");
    input.editor.setEditable(true);
    input.editor.focus();
    if (sendCb) sendCb();
  };

  const restoreBefore = () => {
    if (before && docSize() === size) {
      input.editor.setContent(before.doc);
      input.editor.run(setTextSelection(before.from, before.to));
    }
  };

  const showFallback = (title: string, detail: string) => {
    const canUseSystem = untracked(available);
    fallback.set({
      title,
      detail: canUseSystem ? `${detail}，可切换为系统语音识别` : `${detail}，系统语音识别也不可用`,
      canUseSystemSpeech: canUseSystem,
    });
  };

  const activeLanguage = () => resolveVoiceLanguage(untracked(voicePrefs).language);

  const startSystemSpeech = () => {
    if (session || runnerActive || !untracked(available)) return;
    fallback.set(null);
    pendingSendAfterEnd = null;
    source.set("system");
    machineName.set(null);
    captureSpan();
    heard.set([]);
    seconds.set(0);
    phase.set("asking");
    input.editor.setEditable(false);
    const mine = Speech.start({ lang: activeLanguage(), interim: true });
    session = mine;
    mine.on("start", () => {
      if (session !== mine) return;
      if (untracked(phase) === "asking") phase.set("listening");
      Microphone.listen();
      startHearing(Microphone.level);
      ticking = setInterval(() => seconds.update((n) => n + 1), 1000);
    });
    mine.on("result", ({ text }) => {
      if (session !== mine || !text) return;
      if (docSize() !== size) return leave();
      write(text);
    });
    mine.on("end", ({ error }) => {
      if (session !== mine) return;
      close(!error);
      if (error) input.onProblem(voiceProblem(error));
    });
  };

  const defaultConnectSocket = (
    url: string,
    protocols: string[],
    handlers: { onText: (text: string) => void; onClose: () => void; onError: () => void },
  ): TranscribeSocketLike => {
    let conn: WebSocketConnection | null = null;
    let closed = false;
    const capPrefix = "cairn-transcribe.";
    const tokenProto = protocols.find((p) => p.startsWith(capPrefix));
    const token = tokenProto ? tokenProto.slice(capPrefix.length) : "";
    const targetUrl = token
      ? `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`
      : url;
    void wsConnect(targetUrl).then(
      async (opened) => {
        if (closed) {
          void opened.close().catch(() => {});
          return;
        }
        conn = opened;
        try {
          while (!closed) {
            const frame = await opened.read();
            if (frame === null || closed) break;
            if (typeof frame === "string") handlers.onText(frame);
          }
          if (!closed) handlers.onClose();
        } catch {
          if (!closed) handlers.onError();
        }
      },
      () => {
        if (!closed) handlers.onError();
      },
    );
    return {
      send(data) {
        if (!conn || closed) return;
        void conn.write(data).catch(() => {
          if (!closed) handlers.onError();
        });
      },
      close() {
        closed = true;
        if (conn) void conn.close().catch(() => {});
      },
    };
  };

  const startRunnerSpeech = async (host: HostConfig, teamId: string, candidate: SelectedTranscribeRunner) => {
    fallback.set(null);
    pendingSendAfterEnd = null;
    runnerActive = true;
    const myToken = (runnerToken += 1);
    source.set("runner");
    machineName.set(candidate.displayName);
    captureSpan();
    heard.set([]);
    seconds.set(0);
    phase.set("asking");
    input.editor.setEditable(false);

    const request = input.requestSession ?? requestTranscribeSession;
    let sessionResp: TranscribeSessionResponse;
    try {
      sessionResp = await request(host, teamId, activeLanguage());
    } catch (err) {
      if (runnerToken !== myToken) return;
      close(false);
      if (isNoCapableRunnerError(err)) {
        showFallback("无可用转写执行机", "当前没有在线且支持语音转写的执行机");
        return;
      }
      showFallback("语音转写服务暂不可用", "未能建立执行机转写通道");
      return;
    }
    if (runnerToken !== myToken) return;

    const audioCapture = input.audioCapture;
    if (!audioCapture) {
      close(false);
      showFallback("当前客户端未接入原生录音", "执行机转写会话已就绪，原生音频采集尚未接入");
      return;
    }

    machineName.set(sessionResp.machineName);
    const connect = input.connectSocket ?? defaultConnectSocket;
    let socket: TranscribeSocketLike | null = null;
    socket = connect(runnerTranscribeWsUrl(host, sessionResp.wsPath), sessionResp.wsProtocols, {
      onText(raw) {
        if (runnerToken !== myToken) return;
        const frame = parseRunnerFrame(raw);
        if (!frame) return;
        if (frame.type === "ready") {
          phase.set("listening");
          runnerLevel = 0;
          startHearing(() => runnerLevel);
          ticking = setInterval(() => seconds.update((n) => n + 1), 1000);
          void audioCapture
            .start({
              onPcm: (chunk) => {
                if (runnerToken === myToken) socket?.send(chunk);
              },
              onLevel: (next) => {
                if (runnerToken === myToken) runnerLevel = Math.max(0, Math.min(1, next));
              },
            })
            .catch(() => {
              if (runnerToken !== myToken) return;
              socket?.send(JSON.stringify({ type: "cancel" }));
              socket?.close();
              close(false);
              input.onProblem(voiceProblem("audio-capture"));
            });
          return;
        }
        if (frame.type === "partial") {
          if (docSize() !== size) return leave();
          partialStable.set(frame.stable);
          partialTentative.set(frame.tentative);
          const merged = `${frame.stable}${frame.tentative}`;
          if (merged) write(merged);
          return;
        }
        if (frame.type === "final") {
          if (docSize() === size && frame.text) write(frame.text);
          socket?.close();
          close(true);
          return;
        }
        if (frame.type === "error") {
          socket?.close();
          close(false);
          if (frame.code === "engine_unavailable" || frame.code === "runner_offline") {
            showFallback("无可用转写执行机", "执行机转写引擎当前不可用");
            return;
          }
          input.onProblem({ message: frame.code === "busy" ? "执行机正在处理另一段录音，请稍后再试" : "语音转写中断了，请再试一次" });
        }
      },
      onClose() {
        if (runnerToken !== myToken) return;
        audioCapture.abort();
        close(false);
      },
      onError() {
        if (runnerToken !== myToken) return;
        audioCapture.abort();
        close(false);
        showFallback("无可用转写执行机", "语音转写连接已中断");
      },
    });
    runnerSocket = socket;
  };

  const withMicrophone = (begin: () => void) => () => {
    if (session || runnerActive) return;
    if (!Microphone.present()) return input.onProblem(voiceProblem("audio-capture"));
    begin();
  };

  const start = withMicrophone(() => {
    const host = input.host?.() ?? null;
    const teamId = input.teamId?.();
    const pref = untracked(voicePrefs).engine;
    const candidate = selectTranscribeRunner(input.machines?.(), pref);
    if (host && teamId && candidate) {
      void startRunnerSpeech(host, teamId, candidate);
      return;
    }
    startSystemSpeech();
  });

  const finish = () => {
    if (untracked(phase) === "finishing") return;
    stopHearing();
    if (runnerActive) {
      phase.set("finishing");
      clearInterval(ticking);
      ticking = undefined;
      void Promise.resolve(input.audioCapture?.stop()).finally(() => {
        runnerSocket?.send(JSON.stringify({ type: "commit" }));
      });
      return;
    }
    if (!session) return;
    phase.set("finishing");
    session.stop();
  };

  const finishAndSend = (onSend: () => void) => {
    if (!session && !runnerActive) {
      onSend();
      return;
    }
    pendingSendAfterEnd = onSend;
    finish();
  };

  const leave = () => {
    pendingSendAfterEnd = null;
    if (runnerActive) {
      const sock = runnerSocket;
      input.audioCapture?.abort();
      close(false);
      sock?.send(JSON.stringify({ type: "cancel" }));
      sock?.close();
      return;
    }
    const mine = session;
    if (!mine) return;
    close(false);
    mine.abort();
  };

  const cancel = () => {
    if (!session && !runnerActive) return;
    lastVoiceText = null;
    restoreBefore();
    leave();
  };

  const consumeLastVoiceText = () => {
    const captured = lastVoiceText;
    lastVoiceText = null;
    return captured;
  };

  return {
    phase,
    seconds,
    heard,
    source,
    machineName,
    fallback,
    partialStable,
    partialTentative,
    available,
    active: () => phase() !== "off",
    start,
    finish,
    finishAndSend,
    cancel,
    leave,
    consumeLastVoiceText,
    useSystemSpeech: withMicrophone(startSystemSpeech),
    dismissFallback: () => fallback.set(null),
    toggle: () => (session || runnerActive ? finish() : start()),
  };
}

export type VoiceInput = ReturnType<typeof createVoiceInput>;
