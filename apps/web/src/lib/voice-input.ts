import {
  type MachineCapabilities,
  TRANSCRIBE_SAMPLE_RATE,
  type TranscribeErrorCode,
  transcribeRunnerFrameSchema,
  transcribeSessionResponseSchema,
} from '@cairn/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api } from '../api/client.js';

export type VoicePhase = 'idle' | 'connecting' | 'recording' | 'finishing' | 'fallback' | 'error';

export interface VoiceMachineCandidate {
  readonly id: string;
  readonly displayName?: string;
  readonly registeredName?: string;
  readonly name?: string;
  readonly online: boolean;
  readonly capabilities?: MachineCapabilities | null;
}

export interface SelectedTranscribeRunner {
  readonly id: string;
  readonly displayName: string;
  readonly model?: string;
}

export interface VoiceErrorState {
  readonly code: TranscribeErrorCode | 'mic_denied' | 'mic_unavailable' | 'system_unavailable';
  readonly message: string;
  readonly fallbackAvailable: boolean;
}

const LATIN_BOUNDARY = /[A-Za-z0-9]/;

export function float32ToPcm16(
  input: Float32Array,
  inputRate: number,
  targetRate: number = TRANSCRIBE_SAMPLE_RATE,
): ArrayBuffer {
  if (input.length === 0 || inputRate <= 0 || targetRate <= 0) {
    return new ArrayBuffer(0);
  }
  const ratio = inputRate / targetRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const buffer = new ArrayBuffer(outputLength * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < outputLength; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < Math.max(start + 1, end) && j < input.length; j += 1) {
      sum += input[j] ?? 0;
      count += 1;
    }
    const sample = Math.max(-1, Math.min(1, count > 0 ? sum / count : 0));
    const int16 = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
    view.setInt16(i * 2, int16, true);
  }
  return buffer;
}

export function computeRmsLevel(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i] ?? 0;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  return Math.max(0, Math.min(1, rms * 2.4));
}

export function selectTranscribeRunner(
  machines: readonly VoiceMachineCandidate[] | undefined,
): SelectedTranscribeRunner | null {
  if (!machines || machines.length === 0) return null;
  const eligible = machines.filter(
    (m) =>
      m.online &&
      m.capabilities?.transcribe?.supported === true &&
      m.capabilities.transcribe.available !== false,
  );
  if (eligible.length === 0) return null;
  eligible.sort((a, b) => {
    const aStream = a.capabilities?.transcribe?.streaming === true ? 1 : 0;
    const bStream = b.capabilities?.transcribe?.streaming === true ? 1 : 0;
    return bStream - aStream;
  });
  const chosen = eligible[0];
  if (!chosen) return null;
  const displayName =
    chosen.displayName?.trim() ||
    chosen.capabilities?.computerName?.trim() ||
    chosen.name?.trim() ||
    chosen.registeredName?.trim() ||
    chosen.capabilities?.hostname?.trim() ||
    'Runner';
  return {
    id: chosen.id,
    displayName,
    ...(chosen.capabilities?.transcribe?.model !== undefined
      ? { model: chosen.capabilities.transcribe.model }
      : {}),
  };
}

export function mergeVoiceInsertion(input: {
  baseDraft: string;
  rangeStart: number;
  rangeEnd: number;
  text: string;
}): { draft: string; nextEnd: number } {
  const start = Math.max(0, Math.min(input.rangeStart, input.baseDraft.length));
  const end = Math.max(start, Math.min(input.rangeEnd, input.baseDraft.length));
  if (input.text === '') {
    return { draft: input.baseDraft, nextEnd: end };
  }
  const before = input.baseDraft.slice(0, start);
  const after = input.baseDraft.slice(end);
  const needsLeadSpace =
    before.length > 0 &&
    LATIN_BOUNDARY.test(before[before.length - 1] ?? '') &&
    LATIN_BOUNDARY.test(input.text[0] ?? '');
  const needsTrailSpace =
    after.length > 0 &&
    LATIN_BOUNDARY.test(input.text[input.text.length - 1] ?? '') &&
    LATIN_BOUNDARY.test(after[0] ?? '');
  const inserted = `${needsLeadSpace ? ' ' : ''}${input.text}${needsTrailSpace ? ' ' : ''}`;
  return {
    draft: `${before}${inserted}${after}`,
    nextEnd: start + inserted.length,
  };
}

export function formatVoiceClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionEventLike {
  readonly results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export function hasSystemSpeechRecognition(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

export function isNoCapableRunnerError(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.data === null || typeof err.data !== 'object') {
    return false;
  }
  const payload = err.data as { code?: unknown; fallback?: unknown };
  return payload.code === 'no_capable_runner' || payload.fallback === 'system-speech';
}

function wsOriginFromLocation(): string {
  if (typeof window === 'undefined') return 'ws://localhost';
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}`;
}

export function useVoiceInput(options: {
  readonly teamId: string | undefined;
  readonly machines: readonly VoiceMachineCandidate[] | undefined;
  readonly draft: string;
  readonly onDraftChange: ((next: string) => void) | undefined;
  readonly getSelection?: () => { start: number; end: number };
  readonly disabled?: boolean;
  readonly language?: string;
}) {
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [seconds, setSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const [activeMachineName, setActiveMachineName] = useState<string | null>(null);
  const [partialStable, setPartialStable] = useState('');
  const [partialTentative, setPartialTentative] = useState('');
  const [error, setError] = useState<VoiceErrorState | null>(null);
  const [usingSystemSpeech, setUsingSystemSpeech] = useState(false);

  const draftRef = useRef(options.draft);
  draftRef.current = options.draft;
  const onDraftChangeRef = useRef(options.onDraftChange);
  onDraftChangeRef.current = options.onDraftChange;

  const sessionRef = useRef<{
    ws: WebSocket | null;
    stream: MediaStream | null;
    audioCtx: AudioContext | null;
    processor: ScriptProcessorNode | null;
    source: MediaStreamAudioSourceNode | null;
    recognition: SpeechRecognitionLike | null;
    timer: ReturnType<typeof setInterval> | null;
    baseDraft: string;
    rangeStart: number;
    rangeEnd: number;
    cancelled: boolean;
  } | null>(null);

  const cleanupResources = useCallback(() => {
    const s = sessionRef.current;
    if (!s) return;
    if (s.timer !== null) {
      clearInterval(s.timer);
      s.timer = null;
    }
    if (s.processor !== null) {
      s.processor.onaudioprocess = null;
      s.processor.disconnect();
    }
    s.source?.disconnect();
    if (s.audioCtx && s.audioCtx.state !== 'closed') {
      void s.audioCtx.close().catch((err: unknown) => {
        console.debug('voice audio context close failed', err);
      });
    }
    for (const track of s.stream?.getTracks() ?? []) {
      track.stop();
    }
    s.processor = null;
    s.source = null;
    s.audioCtx = null;
    s.stream = null;
    setLevel(0);
  }, []);

  const resetToIdle = useCallback(() => {
    cleanupResources();
    const s = sessionRef.current;
    if (s?.ws && (s.ws.readyState === WebSocket.OPEN || s.ws.readyState === WebSocket.CONNECTING)) {
      s.ws.close();
    }
    if (s?.recognition) {
      s.recognition.onresult = null;
      s.recognition.onerror = null;
      s.recognition.onend = null;
      s.recognition.abort();
    }
    sessionRef.current = null;
    setPhase('idle');
    setSeconds(0);
    setLevel(0);
    setPartialStable('');
    setPartialTentative('');
    setActiveMachineName(null);
    setUsingSystemSpeech(false);
  }, [cleanupResources]);

  useEffect(() => resetToIdle, [resetToIdle]);

  const applyVoiceText = useCallback((text: string) => {
    const s = sessionRef.current;
    const update = onDraftChangeRef.current;
    if (!s || !update || s.cancelled) return;
    const merged = mergeVoiceInsertion({
      baseDraft: s.baseDraft,
      rangeStart: s.rangeStart,
      rangeEnd: s.rangeEnd,
      text,
    });
    update(merged.draft);
  }, []);

  const start = useCallback(async () => {
    if (options.disabled || !options.teamId || !options.onDraftChange) return;
    if (phase === 'connecting' || phase === 'recording' || phase === 'finishing') return;

    setError(null);
    setPartialStable('');
    setPartialTentative('');
    setSeconds(0);
    setUsingSystemSpeech(false);

    const selection = options.getSelection?.() ?? {
      start: draftRef.current.length,
      end: draftRef.current.length,
    };
    const baseDraft = draftRef.current;

    setPhase('connecting');

    let sessionData: {
      machineName: string;
      wsPath: string;
      wsProtocols: string[];
    };
    try {
      const raw = await api.post<unknown>(
        `/api/teams/${encodeURIComponent(options.teamId)}/transcriptions/session`,
        { language: options.language ?? 'zh-CN' },
      );
      const parsed = transcribeSessionResponseSchema.safeParse(raw);
      if (!parsed.success) {
        setPhase('error');
        setError({
          code: 'failed',
          message: '转写会话响应异常',
          fallbackAvailable: hasSystemSpeechRecognition(),
        });
        return;
      }
      sessionData = parsed.data;
    } catch (err) {
      if (isNoCapableRunnerError(err)) {
        setPhase('fallback');
        setError({
          code: 'no_capable_runner',
          message: '当前没有在线且支持语音转写的执行机',
          fallbackAvailable: hasSystemSpeechRecognition(),
        });
        return;
      }
      setPhase('error');
      setError({
        code: 'failed',
        message: '未能启动语音转写，请重试',
        fallbackAvailable: hasSystemSpeechRecognition(),
      });
      return;
    }

    const holder = {
      ws: null as WebSocket | null,
      stream: null as MediaStream | null,
      audioCtx: null as AudioContext | null,
      processor: null as ScriptProcessorNode | null,
      source: null as MediaStreamAudioSourceNode | null,
      recognition: null as SpeechRecognitionLike | null,
      timer: null as ReturnType<typeof setInterval> | null,
      baseDraft,
      rangeStart: selection.start,
      rangeEnd: selection.end,
      cancelled: false,
    };
    sessionRef.current = holder;
    setActiveMachineName(sessionData.machineName);

    const ws = new WebSocket(
      `${wsOriginFromLocation()}${sessionData.wsPath}`,
      sessionData.wsProtocols,
    );
    ws.binaryType = 'arraybuffer';
    holder.ws = ws;

    const beginCapture = async () => {
      if (sessionRef.current !== holder || holder.cancelled) return;
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        resetToIdle();
        setPhase('error');
        setError({
          code: 'mic_unavailable',
          message: '当前环境没有可用的麦克风接口',
          fallbackAvailable: hasSystemSpeechRecognition(),
        });
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (sessionRef.current !== holder || holder.cancelled) {
          for (const t of stream.getTracks()) t.stop();
          return;
        }
        holder.stream = stream;
        const audioCtx = new AudioContext();
        holder.audioCtx = audioCtx;
        const source = audioCtx.createMediaStreamSource(stream);
        holder.source = source;
        const processor = audioCtx.createScriptProcessor(4096, 1, 1);
        holder.processor = processor;
        processor.onaudioprocess = (event) => {
          if (sessionRef.current !== holder || holder.cancelled) return;
          const samples = event.inputBuffer.getChannelData(0);
          setLevel(computeRmsLevel(samples));
          if (ws.readyState === WebSocket.OPEN) {
            const pcm = float32ToPcm16(samples, audioCtx.sampleRate, TRANSCRIBE_SAMPLE_RATE);
            if (pcm.byteLength > 0) ws.send(pcm);
          }
        };
        source.connect(processor);
        processor.connect(audioCtx.destination);
        setPhase('recording');
        holder.timer = setInterval(() => setSeconds((n) => n + 1), 1000);
      } catch {
        resetToIdle();
        setPhase('error');
        setError({
          code: 'mic_denied',
          message: '请先允许浏览器使用麦克风',
          fallbackAvailable: false,
        });
      }
    };

    ws.addEventListener('message', (ev) => {
      if (sessionRef.current !== holder || holder.cancelled || typeof ev.data !== 'string') return;
      let decoded: unknown;
      try {
        decoded = JSON.parse(ev.data);
      } catch {
        return;
      }
      const parsed = transcribeRunnerFrameSchema.safeParse(decoded);
      if (!parsed.success) return;
      const frame = parsed.data;
      if (frame.type === 'ready') {
        void beginCapture();
        return;
      }
      if (frame.type === 'partial') {
        setPartialStable(frame.stable);
        setPartialTentative(frame.tentative);
        applyVoiceText(`${frame.stable}${frame.tentative}`);
        return;
      }
      if (frame.type === 'final') {
        setPartialStable(frame.text);
        setPartialTentative('');
        applyVoiceText(frame.text);
        resetToIdle();
        return;
      }
      if (frame.type === 'error') {
        const code = frame.code;
        resetToIdle();
        setPhase(code === 'engine_unavailable' || code === 'runner_offline' ? 'fallback' : 'error');
        setError({
          code,
          message:
            code === 'busy'
              ? '执行机正在处理另一段录音，请稍后重试'
              : code === 'engine_unavailable'
                ? '执行机未配置本地转写模型'
                : '语音转写中断，请重试',
          fallbackAvailable: hasSystemSpeechRecognition(),
        });
      }
    });

    ws.addEventListener('close', () => {
      if (sessionRef.current !== holder || holder.cancelled) return;
      resetToIdle();
    });
    ws.addEventListener('error', () => {
      if (sessionRef.current !== holder || holder.cancelled) return;
      resetToIdle();
      setPhase('fallback');
      setError({
        code: 'runner_offline',
        message: '语音转写连接中断',
        fallbackAvailable: hasSystemSpeechRecognition(),
      });
    });
  }, [
    applyVoiceText,
    options.disabled,
    options.getSelection,
    options.language,
    options.onDraftChange,
    options.teamId,
    phase,
    resetToIdle,
  ]);

  const finish = useCallback(() => {
    const s = sessionRef.current;
    if (!s) return;
    if (s.recognition) {
      setPhase('finishing');
      try {
        s.recognition.stop();
      } catch {
        resetToIdle();
      }
      return;
    }
    setPhase('finishing');
    cleanupResources();
    if (s.ws && s.ws.readyState === WebSocket.OPEN) {
      s.ws.send(JSON.stringify({ type: 'commit' }));
      return;
    }
    resetToIdle();
  }, [cleanupResources, resetToIdle]);

  const cancel = useCallback(() => {
    const s = sessionRef.current;
    if (s) {
      s.cancelled = true;
      if (s.ws?.readyState === WebSocket.OPEN) {
        s.ws.send(JSON.stringify({ type: 'cancel' }));
      }
      onDraftChangeRef.current?.(s.baseDraft);
    }
    resetToIdle();
    setError(null);
  }, [resetToIdle]);

  const dismiss = useCallback(() => {
    setError(null);
    if (phase === 'fallback' || phase === 'error') setPhase('idle');
  }, [phase]);

  const startSystemSpeech = useCallback(() => {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor || !options.onDraftChange) {
      setPhase('error');
      setError({
        code: 'system_unavailable',
        message: '当前浏览器不支持系统语音识别',
        fallbackAvailable: false,
      });
      return;
    }
    setError(null);
    setSeconds(0);
    setUsingSystemSpeech(true);
    setActiveMachineName(null);
    const selection = options.getSelection?.() ?? {
      start: draftRef.current.length,
      end: draftRef.current.length,
    };
    const recognition = new Ctor();
    recognition.lang = options.language ?? 'zh-CN';
    recognition.interimResults = true;
    recognition.continuous = true;
    const holder = {
      ws: null,
      stream: null,
      audioCtx: null,
      processor: null,
      source: null,
      recognition,
      timer: setInterval(() => setSeconds((n) => n + 1), 1000),
      baseDraft: draftRef.current,
      rangeStart: selection.start,
      rangeEnd: selection.end,
      cancelled: false,
    };
    sessionRef.current = holder;
    recognition.onresult = (ev) => {
      if (sessionRef.current !== holder || holder.cancelled) return;
      let stable = '';
      let tentative = '';
      for (let i = 0; i < ev.results.length; i += 1) {
        const res = ev.results[i];
        const part = res?.[0]?.transcript ?? '';
        if (res?.isFinal) stable += part;
        else tentative += part;
      }
      setPartialStable(stable);
      setPartialTentative(tentative);
      applyVoiceText(`${stable}${tentative}`);
    };
    recognition.onerror = () => {
      if (sessionRef.current !== holder || holder.cancelled) return;
      resetToIdle();
      setPhase('error');
      setError({
        code: 'system_unavailable',
        message: '系统语音识别中断，请重试',
        fallbackAvailable: false,
      });
    };
    recognition.onend = () => {
      if (sessionRef.current !== holder) return;
      resetToIdle();
    };
    setPhase('recording');
    recognition.start();
  }, [applyVoiceText, options.getSelection, options.language, options.onDraftChange, resetToIdle]);

  return {
    phase,
    seconds,
    level,
    activeMachineName,
    partialStable,
    partialTentative,
    error,
    usingSystemSpeech,
    capableRunner: selectTranscribeRunner(options.machines),
    systemSpeechSupported: hasSystemSpeechRecognition(),
    active: phase === 'connecting' || phase === 'recording' || phase === 'finishing',
    start,
    finish,
    cancel,
    dismiss,
    startSystemSpeech,
  };
}
