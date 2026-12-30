import { describe, expect, it, vi } from 'vitest';
import {
  createLocalTranscribeService,
  createUnavailableTranscribeEngine,
  type TranscribeEngine,
} from '../src/machine/transcribe/transcribe-service.js';

function createFakeSocket() {
  const listeners = new Map<string, Array<(ev: { data?: unknown }) => void>>();
  const sent: Array<string | Uint8Array> = [];
  let closed = false;
  const socket = {
    readyState: 1,
    addEventListener(event: 'message' | 'close' | 'error', fn: (ev: { data?: unknown }) => void) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    send(data: string | Uint8Array) {
      sent.push(data);
    },
    close() {
      if (closed) return;
      closed = true;
      socket.readyState = 3;
      for (const fn of listeners.get('close') ?? []) fn({});
    },
    emitMessage(data: string | ArrayBuffer) {
      for (const fn of listeners.get('message') ?? []) fn({ data });
    },
    emitClose() {
      closed = true;
      socket.readyState = 3;
      for (const fn of listeners.get('close') ?? []) fn({});
    },
    sentJson: () =>
      sent
        .filter((item): item is string => typeof item === 'string')
        .map((item) => JSON.parse(item) as Record<string, unknown>),
  };
  return socket;
}

function makeFakeEngine(opts?: {
  onLoad?: () => void;
  onUnload?: () => void;
  partial?: { stable: string; tentative: string };
  finalText?: string;
  captureHints?: (hints: readonly string[]) => void;
}): TranscribeEngine {
  let loaded = false;
  return {
    name: 'test-qwen3-asr',
    model: 'qwen3-asr-0.6b',
    languages: ['zh', 'en'],
    streaming: true,
    isAvailable: () => true,
    async load() {
      loaded = true;
      opts?.onLoad?.();
    },
    async unload() {
      loaded = false;
      opts?.onUnload?.();
    },
    createSession(input) {
      opts?.captureHints?.(input.hints);
      let bytes = 0;
      return {
        async pushAudio(pcm) {
          if (!loaded) throw new Error('model not loaded');
          bytes += pcm.byteLength;
          return opts?.partial ?? { stable: '帮我检查', tentative: ' cairn' };
        },
        async finish(rest) {
          bytes += rest.byteLength;
          if (!loaded) throw new Error('model not loaded');
          return opts?.finalText ?? `帮我检查 Cairn (${bytes}B)`;
        },
        cancel() {},
      };
    },
  };
}

describe('local transcribe service', () => {
  it('returns explicit engine_unavailable error without fake text when no engine is configured', async () => {
    const logs: string[] = [];
    const service = createLocalTranscribeService({
      engine: createUnavailableTranscribeEngine(),
      log: (line) => logs.push(line),
    });
    expect(service.capability()).toBeUndefined();

    const ws = createFakeSocket();
    await service.attach(ws, {
      sampleRate: 16_000,
      channels: 1,
      hints: ['Cairn'],
    });
    const frames = ws.sentJson();
    expect(frames).toEqual([
      expect.objectContaining({
        type: 'error',
        code: 'engine_unavailable',
      }),
    ]);
    expect(logs.join('\n')).not.toContain('Cairn');
  });

  it('streams partial and final frames, forwards hints, and never logs audio or text', async () => {
    const logs: string[] = [];
    let seenHints: readonly string[] = [];
    const service = createLocalTranscribeService({
      engine: makeFakeEngine({
        partial: { stable: '帮我把', tentative: ' Cairn PR 合入' },
        finalText: '帮我把 Cairn PR 合入 main',
        captureHints: (hints) => {
          seenHints = hints;
        },
      }),
      log: (line) => logs.push(line),
    });

    expect(service.capability()).toEqual({
      supported: true,
      engine: 'test-qwen3-asr',
      model: 'qwen3-asr-0.6b',
      sampleRate: 16_000,
      languages: ['zh', 'en'],
      streaming: true,
      available: true,
    });

    const ws = createFakeSocket();
    await service.attach(ws, {
      sampleRate: 16_000,
      channels: 1,
      language: 'zh-CN',
      hints: ['Cairn', 'cairn-workspace/cairn'],
    });
    expect(seenHints).toEqual(['Cairn', 'cairn-workspace/cairn']);

    const pcm = new Int16Array([0, 1200, -1200, 600]).buffer;
    ws.emitMessage(pcm);
    await new Promise((r) => setTimeout(r, 15));
    ws.emitMessage(JSON.stringify({ type: 'commit' }));
    await new Promise((r) => setTimeout(r, 15));

    const frames = ws.sentJson();
    expect(frames[0]).toEqual({ type: 'ready' });
    expect(frames).toContainEqual({
      type: 'partial',
      stable: '帮我把',
      tentative: ' Cairn PR 合入',
    });
    expect(frames).toContainEqual({
      type: 'final',
      text: '帮我把 Cairn PR 合入 main',
    });
    const combinedLogs = logs.join('\n');
    expect(combinedLogs).not.toContain('帮我把');
    expect(combinedLogs).not.toContain('Cairn');
    expect(combinedLogs).not.toContain('1200');
  });

  it('rejects concurrent recording with busy and auto-unloads model after idle timeout', async () => {
    vi.useFakeTimers();
    try {
      const onLoad = vi.fn();
      const onUnload = vi.fn();
      const service = createLocalTranscribeService({
        engine: makeFakeEngine({ onLoad, onUnload }),
        idleUnloadMs: 1_000,
      });

      const first = createFakeSocket();
      await service.attach(first, { sampleRate: 16_000, channels: 1, hints: [] });
      expect(onLoad).toHaveBeenCalledTimes(1);
      expect(service.status().loaded).toBe(true);
      expect(service.status().busy).toBe(true);

      const second = createFakeSocket();
      await service.attach(second, { sampleRate: 16_000, channels: 1, hints: [] });
      expect(second.sentJson()).toEqual([expect.objectContaining({ type: 'error', code: 'busy' })]);

      first.emitMessage(JSON.stringify({ type: 'cancel' }));
      await vi.advanceTimersByTimeAsync(999);
      expect(onUnload).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(onUnload).toHaveBeenCalledTimes(1);
      expect(service.status().loaded).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hears what is said while the model loads, in one pass, and reloads after a crash', async () => {
    let loads = 0;
    let open: () => void = () => {};
    const pushed: number[] = [];
    let broken = false;
    const service = createLocalTranscribeService({
      engine: {
        name: 'slow',
        isAvailable: () => true,
        load: () => {
          loads += 1;
          return new Promise((resolve) => {
            open = resolve;
          });
        },
        async unload() {},
        createSession: () => ({
          async pushAudio(pcm) {
            if (broken) throw new Error('engine stopped');
            pushed.push(pcm.byteLength);
            return null;
          },
          finish: async (rest) => {
            pushed.push(rest.byteLength);
            return 'done';
          },
          cancel() {},
        }),
      },
    });
    const input = { sampleRate: 16_000, channels: 1, hints: [] };
    const first = createFakeSocket();
    const attached = service.attach(first, input);
    for (let i = 0; i < 5; i += 1) first.emitMessage(new ArrayBuffer(200));
    first.emitMessage(JSON.stringify({ type: 'commit' }));
    open();
    await attached;
    await expect.poll(() => first.sentJson().at(-1)).toEqual({ type: 'final', text: 'done' });
    expect(pushed).toEqual([1_000]);

    broken = true;
    const second = createFakeSocket();
    await service.attach(second, input);
    expect(loads).toBe(1);
    second.emitMessage(new ArrayBuffer(200));
    await expect.poll(() => second.sentJson().at(-1)?.type).toBe('error');

    broken = false;
    const third = service.attach(createFakeSocket(), input);
    await expect.poll(() => loads).toBe(2);
    open();
    await third;
  });
});
