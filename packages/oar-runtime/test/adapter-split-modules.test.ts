import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { OarRuntimeSession } from '../src/engine/adapter.js';
import * as adapter from '../src/engine/adapter.js';
import type { TerminalState } from '../src/engine/adapter-helpers.js';
import { setupAdapterHostBridge } from '../src/engine/adapter-host-bridge.js';
import { attachSessionStreamObserver } from '../src/engine/adapter-stream-observer.js';

describe('adapter split modules', () => {
  it('keeps adapter.ts under 1000 lines and preserves core exports', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../src/engine/adapter.ts'), 'utf8');
    expect(src.split('\n').length).toBeLessThan(1000);
    expect(typeof adapter.runOarWorkerSession).toBe('function');
    expect(typeof adapter.runOarSession).toBe('function');
    expect(typeof adapter.createOarWorkerLifecycle).toBe('function');
    expect(typeof adapter.createOarSessionLifecycle).toBe('function');
    expect(typeof adapter.openOarRuntimeSession).toBe('function');
    expect(typeof adapter.OarStreamRecordPump).toBe('function');
    expect(typeof adapter.OarWorkerControl).toBe('function');
    expect(typeof adapter.OarWorkerInputSource).toBe('function');
  });

  it('setupAdapterHostBridge returns empty bridge state when hostToolsBridge is omitted', async () => {
    const result = await setupAdapterHostBridge({
      runtime: 'codex',
      input: {
        sessionId: 'sess-1',
        runEpoch: 1,
        prompt: 'hello',
        cwd: '/tmp',
      },
      options: {
        append: async () => ({
          sessionId: 'sess-1',
          runEpoch: 1,
          accepted: 0,
          duplicates: 0,
          lastGlobalSeq: 0,
        }),
        reportStatus: async () => {},
      },
      getRunEpoch: () => 1,
    });
    expect(result.mcpServers).toEqual([]);
    expect(result.hostToolsBridge).toBeUndefined();
    expect(result.stdioMcpServers).toEqual([]);
    expect(result.hostToolsCleanups).toEqual([]);
  });

  it('attachSessionStreamObserver forwards streamParts and terminal states', () => {
    const enqueueParts = vi.fn();
    const signalRuntimeTerminal = vi.fn<(state: TerminalState) => void>();
    const onError = vi.fn();
    let emit!: (parts: readonly [], terminal?: TerminalState) => void;
    const unsubSpy = vi.fn();
    const session: OarRuntimeSession = {
      id: 'rt-1',
      rawEvents: () => () => {},
      streamParts: (observer) => {
        emit = observer;
        return unsubSpy;
      },
      async prompt() {
        return { kind: 'accepted' };
      },
      async deliver() {
        return { landed: 'prompted', inputId: 'in-1', result: { kind: 'accepted' } };
      },
      async abort() {
        return { kind: 'accepted' };
      },
      async dispose() {},
    };

    const { unsubscribe, voyageRecorder } = attachSessionStreamObserver({
      runtime: 'codex',
      input: { sessionId: 'sess-1', runEpoch: 1, prompt: 'hi', cwd: '/tmp' },
      options: {
        append: async () => ({
          sessionId: 'sess-1',
          runEpoch: 1,
          accepted: 0,
          duplicates: 0,
          lastGlobalSeq: 0,
        }),
        reportStatus: async () => {},
      },
      session,
      enqueueParts,
      observeTerminal: vi.fn(),
      signalRuntimeTerminal,
      onError,
    });

    expect(voyageRecorder).toBeUndefined();
    emit([], { status: 'completed' });
    expect(enqueueParts).toHaveBeenCalledWith([]);
    expect(signalRuntimeTerminal).toHaveBeenCalledWith({ status: 'completed' });
    unsubscribe();
    expect(unsubSpy).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });
});
