import type { OarRuntimeSession } from '@cairn/oar-runtime';
import { describe, expect, test } from 'vitest';
import { MemoryHold } from '../src/backend/memory-hold.js';
import { OarWorkerSessionDispatcher } from '../src/engine/oar/worker-stream-dispatcher.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

describe('MemoryHold selective worker reclamation (#8453)', () => {
  test('reclaims only finished/archived sessions on ok/low pressure, and evicts protected warm_idle only on critical OOM while never killing active waiting_question', async () => {
    const disposed: string[] = [];
    const controls = new Map<
      string,
      { setWarmIdle: (warm: boolean, retention?: 'reclaim_promptly' | 'preserve') => void }
    >();
    const resolvers = new Map<string, () => void>();

    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => ({
        sessionId: req.sessionId,
        runEpoch: req.runEpoch,
        accepted: 0,
        duplicates: 0,
        lastGlobalSeq: 0,
      }),
      reportStatus: async () => ({ ok: true }),
      runSession: async (input, options) => {
        if (options.control !== undefined) {
          controls.set(input.sessionId, options.control);
          const sessionStub: OarRuntimeSession = {
            id: `rt-${input.sessionId}`,
            rawEvents: () => () => {},
            async prompt() {
              return { kind: 'accepted' };
            },
            async deliver() {
              return { landed: 'rejected', inputId: 'in-1', code: 'unsupported', reason: 'stub' };
            },
            async abort() {
              return { kind: 'accepted' };
            },
            async dispose() {
              disposed.push(input.sessionId);
              resolvers.get(input.sessionId)?.();
            },
          };
          options.control.attach(sessionStub);
        }
        await new Promise<void>((resolve) => {
          resolvers.set(input.sessionId, resolve);
        });
        return {
          status: 'completed',
          runtimeSessionId: `rt-${input.sessionId}`,
          unackedRecords: [],
        };
      },
    });

    const start = (sessionId: string) =>
      dispatcher.enqueue({
        type: 'oar.worker',
        sessionId,
        runEpoch: 1,
        runtime: 'codex',
        prompt: 'test',
      });

    start('sess-done');
    start('sess-needs-input');
    start('sess-waiting-merge');
    start('sess-waiting-question-active');

    await new Promise((r) => setTimeout(r, 20));
    controls.get('sess-done')?.setWarmIdle(true, 'reclaim_promptly');
    controls.get('sess-needs-input')?.setWarmIdle(true, 'preserve');
    controls.get('sess-waiting-merge')?.setWarmIdle(true, 'preserve');

    let availableBytes = 8 * GIB;
    const hold = new MemoryHold({
      availableMemoryBytes: () => availableBytes,
      totalMemoryBytes: () => 16 * GIB,
      env: { CAIRN_MEMORY_HOLD_MIN_FREE_MB: '1024', CAIRN_WORKER_IDLE_TTL_MS: '1' },
      releaseIdleSessions: () => dispatcher.reclaimIdleSessions(),
      releaseCriticalIdleSessions: () => dispatcher.reclaimIdleSessions({ includeProtected: true }),
      releaseExpiredIdleSessions: (maxIdleMs) =>
        dispatcher.reclaimIdleSessions({ maxIdleMs, now: Date.now() + 120_000 }),
    });

    const okOutcome = await hold.checkOnce();
    expect(okOutcome.level).toBe('ok');
    expect(okOutcome.released).toBe(1);
    expect(disposed).toEqual(['sess-done']);

    availableBytes = 700 * MIB;
    const lowOutcome = await hold.checkOnce();
    expect(lowOutcome.level).toBe('low');
    expect(lowOutcome.released).toBe(0);
    expect(disposed).toEqual(['sess-done']);

    availableBytes = 200 * MIB;
    const criticalOutcome = await hold.checkOnce();
    expect(criticalOutcome.level).toBe('critical');
    expect(criticalOutcome.released).toBe(2);
    expect(disposed.sort()).toEqual(['sess-done', 'sess-needs-input', 'sess-waiting-merge']);
    expect(disposed).not.toContain('sess-waiting-question-active');

    resolvers.get('sess-waiting-question-active')?.();
    await dispatcher.dispose({ force: true });
  });

  test('reclaimIdleSessions skips warm_idle sessions with pending steer input even under includeProtected (#9014)', async () => {
    const disposed: string[] = [];
    const controls = new Map<
      string,
      { setWarmIdle: (warm: boolean, retention?: 'reclaim_promptly' | 'preserve') => void }
    >();
    const resolvers = new Map<string, () => void>();

    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => ({
        sessionId: req.sessionId,
        runEpoch: req.runEpoch,
        accepted: 0,
        duplicates: 0,
        lastGlobalSeq: 0,
      }),
      reportStatus: async () => ({ ok: true }),
      runSession: async (input, options) => {
        if (options.control !== undefined) {
          controls.set(input.sessionId, options.control);
          const sessionStub: OarRuntimeSession = {
            id: `rt-${input.sessionId}`,
            rawEvents: () => () => {},
            async prompt() {
              return { kind: 'accepted' };
            },
            async deliver() {
              return { landed: 'rejected', inputId: 'in-1', code: 'unsupported', reason: 'stub' };
            },
            async abort() {
              return { kind: 'accepted' };
            },
            async dispose() {
              disposed.push(input.sessionId);
              resolvers.get(input.sessionId)?.();
            },
          };
          options.control.attach(sessionStub);
        }
        await new Promise<void>((resolve) => {
          resolvers.set(input.sessionId, resolve);
        });
        return {
          status: 'completed',
          runtimeSessionId: `rt-${input.sessionId}`,
          unackedRecords: [],
        };
      },
    });

    for (const sessionId of ['sess-steered', 'sess-idle']) {
      dispatcher.enqueue({
        type: 'oar.worker',
        sessionId,
        runEpoch: 1,
        runtime: 'codex',
        prompt: 'initial',
      });
    }

    await new Promise((r) => setTimeout(r, 20));
    controls.get('sess-steered')?.setWarmIdle(true, 'reclaim_promptly');
    controls.get('sess-idle')?.setWarmIdle(true, 'reclaim_promptly');

    dispatcher.input({
      type: 'oar.worker.input',
      sessionId: 'sess-steered',
      runEpoch: 1,
      text: 'owner steer message',
    });

    const reclaimed = await dispatcher.reclaimIdleSessions({ includeProtected: true });
    expect(reclaimed).toBe(1);
    expect(disposed).toEqual(['sess-idle']);

    resolvers.get('sess-steered')?.();
    await dispatcher.dispose({ force: true });
  });
});
