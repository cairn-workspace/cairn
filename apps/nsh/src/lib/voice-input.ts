import { signal, Storage, untracked } from "nsh";
import { currentPlatformOs, isPlatformCapabilityNative } from "./platform/index";
import { insertContentAt, type RichEditorSession, type RichNodeJSON, setTextSelection } from "nsh/base";
import { Microphone } from "cairn/native";
import { Speech, type SpeechErrorCode, type SpeechSession } from "nsh-extra";
import { connect as wsConnect } from "websocket";
import { requestTranscribeSession } from "../api/http";
import type { CairnMachine, HostConfig, SpeechModelState, TranscribeSessionResponse } from "../api/types";
import { deviceName } from "./format";
import { type I18nKey, t } from "../i18n";
import { isNoCapableRunnerError } from "./request-error";
import { probeMicCapability } from "./phone-voice-bridge";
import { STORAGE_KEYS } from "./storage-keys";
import { updateVoicePrefs, type VoiceEnginePref, voicePrefs } from "./voice-prefs";
import { voiceVocabState } from "./voice-vocab";

export const systemEngineLabel = () => t("voiceInput.systemEngine");
const TAKE_MS = 100;
const TOKEN_PREFIX = "cairn-transcribe.";
const FRAME_BYTES = 32_000;
const COMMIT = JSON.stringify({ type: "commit" });
const ASKING_TIMEOUT_MS = 3_000;
const FINISHING_TIMEOUT_MS = 2_500;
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

export interface TalkingOptions {
  saidMs: number;
  onSilence: () => void;
}

export interface ReadySpeechModel {
  machineId: string;
  machineName: string;
  model: SpeechModelState;
}

export interface TranscribeSocketLike {
  send(data: string | Uint8Array): void;
  close(): void;
}

const LATIN = /[A-Za-z0-9]/;

const PROBLEM_KEYS: Record<SpeechErrorCode, { key: I18nKey; settings?: boolean }> = {
  "not-allowed": { key: "voiceInput.err.notAllowed", settings: true },
  "no-speech": { key: "voiceInput.err.noSpeech" },
  "audio-capture": { key: "voiceInput.err.audioCapture" },
  network: { key: "voiceInput.err.network" },
  "language-not-supported": { key: "voiceInput.err.langUnsupported" },
  unavailable: { key: "voiceInput.err.unavailable" },
  failed: { key: "voiceInput.err.failed" },
};

export const voiceProblem = (code: SpeechErrorCode): VoiceProblem => {
  const entry = PROBLEM_KEYS[code];
  return entry.settings ? { message: t(entry.key), settings: true } : { message: t(entry.key) };
};

export const clockText = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

export function hearLevel(heard: readonly HeardLevel[], elapsedMs: number, level: number): readonly HeardLevel[] {
  const last = heard[heard.length - 1]?.at ?? -1;
  const due = Math.floor(elapsedMs / BAR_MS);
  if (due <= last) return heard;
  const first = Math.max(last + 1, due - BARS_KEPT + 1);
  const next = Array.from({ length: due - first + 1 }, (_, i) => ({ at: first + i, level }));
  return [...heard, ...next].slice(-BARS_KEPT);
}

export const speechMachines = (machines: readonly CairnMachine[]) =>
  machines.filter((machine) => machine.online === true && (machine.capabilities?.transcribe?.models?.length ?? 0) > 0);

function readySpeechModels(machines: readonly CairnMachine[]): ReadySpeechModel[] {
  return speechMachines(machines).flatMap((machine) =>
    (machine.capabilities?.transcribe?.models ?? [])
      .filter((model) => model.state === "ready")
      .map((model) => ({ machineId: machine.id, machineName: deviceName(machine), model })),
  );
}

export function speechModelInUse(
  machines: readonly CairnMachine[],
  engine: VoiceEnginePref = "auto",
): ReadySpeechModel | null {
  if (engine === "system") return null;
  const ready = readySpeechModels(machines);
  return ready.find((entry) => entry.model.id === engine) ?? ready[0] ?? null;
}

export function voiceEngineItems(machines: readonly CairnMachine[]) {
  const inUse = speechModelInUse(machines, voicePrefs().engine)?.model.id ?? "system";
  const engines = new Map(readySpeechModels(machines).map((entry) => [entry.model.id, entry.model.label]));
  engines.set("system", systemEngineLabel());
  return [...engines].map(([id, label]) => ({
    label,
    checked: inUse === id,
    onSelect: () => updateVoicePrefs({ engine: id }),
  }));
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

export type VoiceEditorPort = Pick<
  RichEditorSession,
  "selection" | "doc" | "characters" | "textBetween" | "run" | "setContent" | "setEditable" | "focus"
>;

export type VoiceSpeechSession = Pick<SpeechSession, "on" | "stop" | "abort">;

export type VoiceSpeechPort = {
  available(): Promise<boolean>;
  start(options?: { lang?: string; interim?: boolean }): VoiceSpeechSession;
};

export function createVoiceInput(input: {
  editor: VoiceEditorPort;
  onProblem: (problem: VoiceProblem) => void;
  host?: () => HostConfig | null;
  teamId?: () => string | undefined;
  machines?: () => readonly CairnMachine[];
  speech?: VoiceSpeechPort;
}) {
  const speech = input.speech ?? Speech;
  const phase = signal<VoicePhase>("off");
  const seconds = signal(0);
  const heard = signal<readonly HeardLevel[]>([]);
  const source = signal<VoiceSource>("system");
  const machineName = signal<string | null>(null);
  const fallback = signal<VoiceFallbackPrompt | null>(null);
  const partialStable = signal("");
  const partialTentative = signal("");
  const systemAvailable = signal(isPlatformCapabilityNative("system_dictation", currentPlatformOs()));
  void speech.available().then((yes) => systemAvailable.set(yes));
  const modelInUse = () => speechModelInUse(input.machines?.() ?? [], voicePrefs().engine);

  let session: VoiceSpeechSession | null = null;
  let runnerSocket: TranscribeSocketLike | null = null;
  let runnerActive = false;
  let mockActive = false;
  let sessionToken = 0;
  let runnerToken = 0;
  let ticking: ReturnType<typeof setInterval> | undefined;
  let waveTimer: ReturnType<typeof setInterval> | undefined;
  let takeTimer: ReturnType<typeof setInterval> | undefined;
  let askingTimer: ReturnType<typeof setTimeout> | undefined;
  let finishingTimer: ReturnType<typeof setTimeout> | undefined;
  let lastTake: Uint8Array = new Uint8Array();
  let pendingSendAfterEnd: (() => void) | null = null;
  let lastVoiceText: string | null = null;
  let place = { from: 0, to: 0 };
  let before: { doc: RichNodeJSON; from: number; to: number } | null = null;
  let lead = "";
  let talking: TalkingOptions | null = null;
  let echoFree = false;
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
    clearInterval(takeTimer);
    takeTimer = undefined;
    if (!echoFree) Microphone.rest();
  };

  const openMicrophone = () => {
    if (echoFree) return true;
    echoFree = talking !== null && Microphone.listen(true);
    return echoFree || Microphone.listen(false);
  };

  const hangUp = () => {
    if (!echoFree) return;
    echoFree = false;
    Microphone.rest();
  };

  const sendPcm = (socket: TranscribeSocketLike, pcm: Uint8Array) => {
    for (let at = 0; at < pcm.length; at += FRAME_BYTES) socket.send(pcm.slice(at, at + FRAME_BYTES));
  };

  const countSeconds = () => {
    ticking = setInterval(() => seconds.update((n) => n + 1), 1000);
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

  const clearWatchdogs = () => {
    if (askingTimer !== undefined) {
      clearTimeout(askingTimer);
      askingTimer = undefined;
    }
    if (finishingTimer !== undefined) {
      clearTimeout(finishingTimer);
      finishingTimer = undefined;
    }
  };

  const close = (runPendingSend = false) => {
    const sendCb = runPendingSend ? pendingSendAfterEnd : null;
    pendingSendAfterEnd = null;
    session = null;
    runnerSocket = null;
    runnerActive = false;
    mockActive = false;
    sessionToken += 1;
    runnerToken += 1;
    clearWatchdogs();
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
    fallback.set({ title, detail, canUseSystemSpeech: untracked(systemAvailable) });
  };

  const startSystemSpeech = () => {
    if (session || runnerActive || !untracked(systemAvailable)) return;
    fallback.set(null);
    pendingSendAfterEnd = null;
    clearWatchdogs();
    const myToken = (sessionToken += 1);
    source.set("system");
    machineName.set(null);
    captureSpan();
    heard.set([]);
    seconds.set(0);
    phase.set("asking");
    input.editor.setEditable(false);
    const mine = speech.start({ lang: untracked(voicePrefs).language, interim: true });
    session = mine;
    askingTimer = setTimeout(() => {
      if (sessionToken !== myToken || session !== mine || untracked(phase) !== "asking") return;
      close(false);
      mine.abort();
      input.onProblem(voiceProblem("unavailable"));
    }, ASKING_TIMEOUT_MS);
    mine.on("start", () => {
      if (sessionToken !== myToken || session !== mine) return;
      if (askingTimer !== undefined) {
        clearTimeout(askingTimer);
        askingTimer = undefined;
      }
      if (untracked(phase) === "asking") phase.set("listening");
      openMicrophone();
      startHearing(Microphone.level);
      countSeconds();
    });
    mine.on("result", ({ text }) => {
      if (sessionToken !== myToken || session !== mine || !text) return;
      if (docSize() !== size) return leave();
      write(text);
    });
    mine.on("end", ({ error }) => {
      if (sessionToken !== myToken || session !== mine) return;
      const quiet = error === "no-speech" ? talking?.onSilence : undefined;
      close(!error || quiet !== undefined);
      if (quiet) quiet();
      else if (error) input.onProblem(voiceProblem(error));
    });
  };

  const connectSocket = (
    url: string,
    protocols: string[],
    handlers: { onText: (text: string) => void; onLost: () => void },
  ): TranscribeSocketLike => {
    const token = protocols.find((entry) => entry.startsWith(TOKEN_PREFIX))?.slice(TOKEN_PREFIX.length) ?? "";
    const opening = wsConnect(`${url}?token=${encodeURIComponent(token)}`);
    let closed = false;
    const lost = () => {
      if (!closed) handlers.onLost();
    };
    const listen = async () => {
      const connection = await opening;
      while (!closed) {
        const frame = await connection.read();
        if (frame === null) break;
        if (!closed && typeof frame === "string") handlers.onText(frame);
      }
      lost();
    };
    void listen().catch(lost);
    let sending: Promise<unknown> = opening;
    return {
      send(data) {
        sending = sending.then(async () => {
          if (!closed) await (await opening).write(data);
        });
        sending.catch(lost);
      },
      close() {
        closed = true;
        void opening.then((connection) => connection.close()).catch(() => {});
      },
    };
  };

  const startRunnerSpeech = async (host: HostConfig, teamId: string, chosen: ReadySpeechModel) => {
    if (!openMicrophone()) return input.onProblem(voiceProblem("audio-capture"));
    fallback.set(null);
    pendingSendAfterEnd = null;
    runnerActive = true;
    const myToken = (runnerToken += 1);
    source.set("runner");
    machineName.set(chosen.machineName);
    captureSpan();
    seconds.set(0);
    phase.set("listening");
    input.editor.setEditable(false);
    startHearing(Microphone.level);
    countSeconds();

    const lost = (detail: string) => {
      close(false);
      showFallback(t("voiceInput.modelNotConnected", { label: chosen.model.label }), detail);
    };
    let opened: TranscribeSessionResponse;
    try {
      opened = await requestTranscribeSession(host, teamId, {
        machineId: chosen.machineId,
        model: chosen.model.id,
        vocabulary: untracked(voiceVocabState).learned,
      });
    } catch (err) {
      if (runnerToken !== myToken) return;
      return lost(isNoCapableRunnerError(err) ? t("voiceInput.machineOfflineOrDeleted", { machine: chosen.machineName }) : t("voiceInput.serverNoResponse"));
    }
    if (runnerToken !== myToken) return;

    const finishing = untracked(phase) === "finishing";
    const socket = connectSocket(runnerTranscribeWsUrl(host, opened.wsPath), opened.wsProtocols, {
      onText(raw) {
        if (runnerToken !== myToken) return;
        const frame = parseRunnerFrame(raw);
        if (!frame || frame.type === "ready") return;
        if (frame.type === "partial") {
          if (docSize() !== size) return leave();
          partialStable.set(frame.stable);
          partialTentative.set(frame.tentative);
          const merged = `${frame.stable}${frame.tentative}`;
          if (merged) write(merged);
          return;
        }
        socket.close();
        if (frame.type === "final") {
          if (docSize() === size && frame.text) write(frame.text);
          close(true);
          return;
        }
        if (frame.code === "engine_unavailable" || frame.code === "runner_offline") {
          return lost(t("voiceInput.machineOfflineOrDeleted", { machine: chosen.machineName }));
        }
        close(false);
        input.onProblem({
          message: frame.code === "busy" ? t("voiceInput.busy") : t("voiceInput.err.failed"),
        });
      },
      onLost() {
        if (runnerToken === myToken) lost(t("voiceInput.connectionLost"));
      },
    });
    runnerSocket = socket;
    if (finishing) {
      sendPcm(socket, lastTake);
      socket.send(COMMIT);
      return;
    }
    const sendHeard = () => sendPcm(socket, Microphone.take());
    sendHeard();
    takeTimer = setInterval(sendHeard, TAKE_MS);
  };

  const withMicrophone = (begin: () => void) => (options?: TalkingOptions) => {
    if (session || runnerActive) return;
    talking = options ?? null;
    if (talking && echoFree) Microphone.keep(talking.saidMs);
    const micProbe = probeMicCapability();
    if (!micProbe.canCapture) return input.onProblem(voiceProblem(micProbe.reason ?? "audio-capture"));
    begin();
  };

  const start = withMicrophone(() => {
    const host = input.host?.() ?? null;
    const teamId = input.teamId?.();
    const chosen = untracked(modelInUse);
    if (host && teamId && chosen) {
      void startRunnerSpeech(host, teamId, chosen);
      return;
    }
    startSystemSpeech();
  });

  const finish = () => {
    const currentPhase = untracked(phase);
    if (currentPhase === "finishing" || currentPhase === "off") return;
    if (mockActive) {
      close(true);
      return;
    }
    if (currentPhase === "asking" && !runnerActive) {
      leave();
      return;
    }
    if (runnerActive) {
      const myToken = runnerToken;
      phase.set("finishing");
      clearInterval(ticking);
      ticking = undefined;
      lastTake = Microphone.take();
      if (runnerSocket) {
        sendPcm(runnerSocket, lastTake);
        runnerSocket.send(COMMIT);
      }
      stopHearing();
      clearWatchdogs();
      finishingTimer = setTimeout(() => {
        if (runnerToken !== myToken || !runnerActive) return;
        const sock = runnerSocket;
        close(true);
        sock?.close();
      }, FINISHING_TIMEOUT_MS);
      return;
    }
    stopHearing();
    const mine = session;
    if (!mine) {
      close(false);
      return;
    }
    const myToken = sessionToken;
    phase.set("finishing");
    clearWatchdogs();
    finishingTimer = setTimeout(() => {
      if (sessionToken !== myToken || session !== mine) return;
      close(true);
      mine.abort();
    }, FINISHING_TIMEOUT_MS);
    mine.stop();
  };

  const finishAndSend = (onSend: () => void) => {
    if (!session && !runnerActive && !mockActive) {
      onSend();
      return;
    }
    pendingSendAfterEnd = onSend;
    finish();
  };

  const leave = () => {
    pendingSendAfterEnd = null;
    if (mockActive) {
      close(false);
      return;
    }
    if (runnerActive) {
      const sock = runnerSocket;
      close(false);
      sock?.close();
      return;
    }
    const mine = session;
    if (!mine) return;
    close(false);
    mine.abort();
  };

  const cancel = () => {
    if (!session && !runnerActive && !mockActive) return;
    lastVoiceText = null;
    restoreBefore();
    leave();
  };

  const consumeLastVoiceText = () => {
    const captured = lastVoiceText;
    lastVoiceText = null;
    return captured;
  };

  void Storage.getItem(STORAGE_KEYS.VOICE_MOCK_TRANSCRIPT)
    .then((raw) => {
      if (!raw || session || runnerActive || mockActive) return;
      mockActive = true;
      captureSpan();
      write(raw);
      partialStable.set(raw);
      partialTentative.set("");
      seconds.set(4);
      phase.set("listening");
      input.editor.setEditable(false);
    })
    .catch(() => undefined);

  return {
    phase,
    seconds,
    heard,
    source,
    machineName,
    fallback,
    partialStable,
    partialTentative,
    available: () => systemAvailable() || modelInUse() !== null || mockActive,
    active: () => phase() !== "off",
    start: (options?: TalkingOptions) => start(options),
    finish,
    finishAndSend,
    cancel,
    leave,
    consumeLastVoiceText,
    useSystemSpeech: () => withMicrophone(startSystemSpeech)(),
    hearsOverSpeaker: () => echoFree,
    level: () => (echoFree ? Microphone.level() : 0),
    mute: (muted: boolean) => Microphone.mute(muted),
    hangUp,
    dismissFallback: () => fallback.set(null),
    toggle: () => (session || runnerActive || mockActive ? finish() : start()),
  };
}

export type VoiceInput = ReturnType<typeof createVoiceInput>;
