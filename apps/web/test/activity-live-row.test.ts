import type { StepActivity } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { mapChief } from '../src/api/mappers.js';
import { NOW } from './helpers.js';

function act(stepId: string, phase: StepActivity['phase'], extra?: object): StepActivity {
  return { stepId, phase, at: NOW - 2_000, ...extra } as StepActivity;
}

describe('mapChief activity phase (#905 W7)', () => {

  const ENV = {
    chief: {
      id: 'chief-u1-t1',
      userId: 'u1',
      teamId: 't1',
      agent: null,
      lastTurnAt: null,
      createdAt: 0,
      tz: null,
      model: null,
    },
    agentActor: null,
    context: null,
    watches: [],
    wakes: [],
  } as unknown as Parameters<typeof mapChief>[0];

  const THREAD = {
    id: 'chief-bbb',
    chiefId: 'chief-u1-t1',
    userId: 'u1',
    teamId: 't1',
    title: '线程乙',
    createdAt: 2,
    updatedAt: 2,
    lastTurnAt: null,
    session: { runtime: 'pi', id: 's2', openedAt: 2 },
    pendingSessionResumeAt: null,
    toolDefHashes: {},
    toolResultHashes: {},
    activeRun: { phase: 'chief' },
  } as unknown as import('@cairn/shared').ChiefThread;

  const USER = {
    id: 'AbCdEfGhIjKlMnOpQrStU',
    role: 'user',
    content: '派一下',
    createdAt: NOW,
  } as unknown as import('../src/api/mappers.js').MessageRow;

  function chiefOf(activity?: StepActivity | null) {
    return mapChief(ENV, {
      threads: [THREAD],
      activeThreadId: 'chief-bbb',
      messages: [USER],
      ...(activity !== undefined ? { activity } : {}),
    });
  }

  test('no activity → presence row label `处理中…` unchanged (zero regression)', () => {
    const row = chiefOf().stream?.at(-1);
    expect(row).toMatchObject({ kind: 'streaming', label: '处理中…' });
  });

  test('thinking phase takes over the label + signalAt comes along', () => {
    expect(chiefOf(act('step-chief-1', 'thinking')).stream?.at(-1)).toMatchObject({
      kind: 'streaming',
      label: '模型思考中…',
    });
  });

  test('tool phase → runningTool projection (the dead activeRun.tool slot yields to the live signal)', () => {
    const vm = chiefOf(act('step-chief-1', 'tool', { tool: 'docs' }));
    expect(vm.runningTool).toBe('docs');
    expect(vm.stream?.at(-1)).toMatchObject({
      kind: 'streaming',
      label: '正在执行工具：{n}',
      labelVars: { n: 'docs' },
    });
  });

  test('a background wake turn after a settled 22m-old user turn uses activeRun.claimedAt rather than the old user timestamp', () => {
    const oldUser = {
      ...USER,
      createdAt: NOW - 22 * 60_000,
    };
    const oldReply = {
      ...USER,
      id: 'chief-msg-old-1',
      role: 'assistant' as const,
      content: JSON.stringify([{ type: 'text', text: '已发回处理' }]),
      createdAt: NOW - 20 * 60_000,
    };

    const withClaimed = mapChief(ENV, {
      threads: [
        {
          ...THREAD,
          activeRun: { phase: 'chief', stepId: 'wake-step-1', claimedAt: NOW - 12_000 },
        },
      ],
      activeThreadId: 'chief-bbb',
      messages: [oldUser, oldReply],
      activity: act('wake-step-1', 'thinking'),
    });
    expect(withClaimed.stream?.at(-1)).toMatchObject({
      kind: 'streaming',
      label: '模型思考中…',
      startedAt: NOW - 12_000,
    });

    const withoutClaimed = mapChief(ENV, {
      threads: [THREAD],
      activeThreadId: 'chief-bbb',
      messages: [oldUser, oldReply],
      activity: act('wake-step-1', 'thinking'),
    });
    expect(withoutClaimed.stream?.at(-1)).not.toHaveProperty('startedAt');
  });
});

describe('mapChief queue projection (#1108 Q6)', () => {

  const ENV_Q = {
    chief: {
      id: 'chief-u1-t1',
      userId: 'u1',
      teamId: 't1',
      agent: null,
      lastTurnAt: null,
      createdAt: 0,
      tz: null,
      model: null,
    },
    agentActor: null,
    context: null,
    watches: [],
    wakes: [],
  } as unknown as Parameters<typeof mapChief>[0];

  const THREAD_Q = {
    id: 'chief-bbb',
    chiefId: 'chief-u1-t1',
    userId: 'u1',
    teamId: 't1',
    title: '线程乙',
    createdAt: 2,
    updatedAt: 2,
    lastTurnAt: null,
    session: { runtime: 'pi', id: 's2', openedAt: 2 },
    pendingSessionResumeAt: null,
    toolDefHashes: {},
    toolResultHashes: {},
    activeRun: { phase: 'chief' },
  } as unknown as import('@cairn/shared').ChiefThread;

  const USER_Q = {
    id: 'AbCdEfGhIjKlMnOpQrStU',
    role: 'user',
    content: '派一下',
    createdAt: NOW,
  } as unknown as import('../src/api/mappers.js').MessageRow;

  function chiefOfThread(thread: import('@cairn/shared').ChiefThread) {
    return mapChief(ENV_Q, {
      threads: [thread],
      activeThreadId: 'chief-bbb',
      messages: [USER_Q],
    });
  }

  test('Q6: turnQueue with machine → one connecting verb and no queue detail; when it disappears → `处理中`', () => {
    const queuedTail = chiefOfThread({
      ...THREAD_Q,
      turnQueue: { position: 3, waitingFor: { machineId: 'm1', name: 'studioMac' } },
    }).stream?.at(-1);
    expect(queuedTail).not.toHaveProperty('labelDetail');
    expect(
      chiefOfThread({
        ...THREAD_Q,
        turnQueue: {
          position: 3,
          waitingFor: { machineId: 'm1', name: 'studioMac' },
        },
      }).stream?.at(-1),
    ).toMatchObject({
      kind: 'streaming',
      label: '正在连接 {machine}…',
      labelVars: { machine: 'studioMac' },
    });
    expect(
      chiefOfThread({ ...THREAD_Q, turnQueue: { position: 1, waitingFor: null } }).stream?.at(-1),
    ).toMatchObject({
      kind: 'streaming',
      label: '处理中…',
    });

    expect(chiefOfThread({ ...THREAD_Q }).stream?.at(-1)).toMatchObject({
      kind: 'streaming',
      label: '处理中…',
    });
  });

  test('Q7: an offline Runner projects its notice kind and machine', () => {
    expect(
      chiefOfThread({
        ...THREAD_Q,
        turnQueue: {
          position: 1,
          waitingFor: { machineId: 'm1', name: 'studioMac' },
          blocked: { kind: 'machine-offline', missing: [] },
        },
      }).stream?.at(-1),
    ).toMatchObject({
      kind: 'streaming',
      label: '排队中：等执行机上线',
      queueWait: { kind: 'machine-offline', machine: 'studioMac' },
    });
  });

  test('Q8: an unroutable Coordinator names its one cause and carries the kind its fix links need', () => {
    expect(
      chiefOfThread({
        ...THREAD_Q,
        turnQueue: {
          position: 1,
          waitingFor: null,
          blocked: { kind: 'coordinator-provider-no-key', missing: ['deepseek'] },
        },
      }).stream?.at(-1),
    ).toMatchObject({
      kind: 'streaming',
      blocked: true,
      blockedKind: 'coordinator-provider-no-key',
      label: 'Coordinator 规则用的服务商「{name}」没有 API key',
      labelVars: { name: 'deepseek' },
    });
  });
});
