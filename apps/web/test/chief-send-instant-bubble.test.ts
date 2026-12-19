import type { ChiefThread } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import * as hooks from '../src/api/hooks.js';
import * as chiefSurface from '../src/coordinator/use-chief-surface.js';
import type { ChiefStreamItem } from '../src/types/records.js';

function thread(patch: Partial<ChiefThread> = {}): ChiefThread {
  return {
    id: 'thread-1',
    chiefId: 'chief-u1-t1',
    userId: 'u1',
    teamId: 'team-1',
    projectId: null,
    title: 'Coordinator',
    createdAt: 100,
    updatedAt: 100,
    lastTurnAt: 100,
    session: { runtime: 'pi', id: 's1', openedAt: 1 },
    pendingSessionResumeAt: null,
    toolDefHashes: {},
    toolResultHashes: {},
    activeRun: null,
    ...patch,
  };
}

describe('instant Coordinator bubble responsiveness on send', () => {
  test('upserts an existing thread with activeRun from chiefSend and preserves a newer live activeRun', () => {
    const upsert = (hooks as Record<string, unknown>).upsertChiefThread as
      | ((threads: readonly ChiefThread[] | undefined, next: ChiefThread) => ChiefThread[])
      | undefined;
    expect(typeof upsert).toBe('function');

    const before = [thread({ id: 'thread-1', activeRun: null }), thread({ id: 'thread-2' })];
    const updated = thread({ id: 'thread-1', activeRun: { phase: 'chief' } });
    const after = upsert!(before, updated);

    expect(after).toHaveLength(2);
    expect(after[0]?.activeRun).toEqual({ phase: 'chief' });
    expect(upsert!([thread({ id: 'thread-2' })], updated)).toHaveLength(2);

    const staleReturn = thread({ id: 'thread-1', activeRun: null });
    expect(upsert!(after, staleReturn)[0]?.activeRun).toEqual({ phase: 'chief' });
  });

  test('appends an optimistic typing indicator while sending or sendInFlight when healthy', () => {
    const appendOptimistic = (chiefSurface as Record<string, unknown>).appendOptimisticChiefStream as
      | ((
          stream: readonly ChiefStreamItem[],
          unlanded: readonly ChiefStreamItem[],
          options: {
            connected: boolean;
            bound: boolean;
            hasOutage: boolean;
            sendInFlight?: boolean;
          },
        ) => ChiefStreamItem[])
      | undefined;
    expect(typeof appendOptimistic).toBe('function');

    const sending: ChiefStreamItem = {
      kind: 'user',
      text: 'hi',
      markdown: 'hi',
      outboxKey: 'k1',
      delivery: 'sending',
    };
    const healthy = { connected: true, bound: true, hasOutage: false };

    const result = appendOptimistic!([], [sending], healthy);
    expect(result).toHaveLength(2);
    expect(result[1]).toMatchObject({ kind: 'streaming', label: '处理中…' });

    const landedUser: ChiefStreamItem = { kind: 'user', id: 'm1', text: 'hi' };
    const earlySse = appendOptimistic!([landedUser], [], { ...healthy, sendInFlight: true });
    expect(earlySse).toHaveLength(2);
    expect(earlySse[1]).toMatchObject({ kind: 'streaming', label: '处理中…' });

    const alreadyStreaming: ChiefStreamItem = { kind: 'streaming', label: '处理中…' };
    expect(appendOptimistic!([alreadyStreaming], [sending], healthy)).toHaveLength(2);

    const failed: ChiefStreamItem = { ...sending, delivery: 'failed' };
    expect(appendOptimistic!([], [failed], healthy)).toHaveLength(1);
    expect(appendOptimistic!([], [sending], { ...healthy, connected: false })).toHaveLength(1);
    expect(appendOptimistic!([], [sending], { ...healthy, bound: false })).toHaveLength(1);
    expect(appendOptimistic!([], [sending], { ...healthy, hasOutage: true })).toHaveLength(1);
  });
});
