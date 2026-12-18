import { type ChiefGetResponse, type ChiefThread, TAKEOVER_HANDED_BACK } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { mapChief, mapChiefStream, type MessageRow } from '../src/api/mappers.js';
import { resolveLatestInlineHtml } from '../src/detail/inline-html-policy.js';
import { createdTodoMessage as created } from './fixtures/chief-create-todo.js';

const NOW = 1_758_000_000_000;

const ENV = {
  chief: {
    id: 'chief-u1-t1',
    userId: 'u1',
    teamId: 't1',
    agent: { agentId: 'agent-1' },
    lastTurnAt: null,
    createdAt: 0,
    tz: null,
    model: null,
  },
  agentActor: null,
  context: null,
  watches: [],
  wakes: [],
} as unknown as ChiefGetResponse;

function row(id: string, role: MessageRow['role'], content: unknown, createdAt = 100): MessageRow {
  return { id, role, content, createdAt } as MessageRow;
}

function call(
  id: string,
  name: string,
  args: unknown,
  result?: unknown,
  isError?: boolean,
): MessageRow {
  return {
    id,
    role: 'assistant',
    content: {
      kind: 'toolcall',
      call: {
        id: `c-${id}`,
        name,
        arguments: args,
        startedAt: NOW,
        endedAt: NOW + 1,
        ...(result !== undefined ? { result } : {}),
        ...(isError !== undefined ? { isError } : {}),
      },
    },
    createdAt: NOW,
  } as MessageRow;
}

describe('retired chief rows and opening chips', () => {
  test('legacy chief_ack and chief_daily_report rows render no Coordinator bubble', () => {
    expect(
      mapChiefStream([
        row(
          'ack-m-1',
          'system',
          JSON.stringify({ kind: 'chief_ack', message: '我先核对「部署状态」。', provenance: 'user' }),
        ),
        row('answer', 'assistant', '部署在 f7b92a6 上运行。'),
      ]),
    ).toEqual([
      { kind: 'robot', markdown: '部署在 f7b92a6 上运行。', seconds: '', id: 'answer', createdAt: 100 },
    ]);

    expect(
      mapChiefStream([
        row('ack-bad', 'system', JSON.stringify({ kind: 'chief_ack', message: '我先核对「x」。' })),
      ]),
    ).toEqual([]);

    expect(
      mapChiefStream([
        row(
          'chief-report-r1',
          'system',
          JSON.stringify({ kind: 'chief_daily_report', day: '2026-10-27', status: 'posted' }),
        ),
        row('answer', 'assistant', '你好。'),
      ]),
    ).toEqual([{ kind: 'robot', markdown: '你好。', seconds: '', id: 'answer', createdAt: 100 }]);
  });

  test('a channel opening that offers chips before any reply text closes cleanly on user message', () => {
    const THREAD = {
      id: 'chief-channel',
      chiefId: 'chief-u1-t1',
      userId: 'u1',
      teamId: 't1',
      projectId: 'p-1',
      title: 'dogfood',
      createdAt: 1,
      updatedAt: 1,
      lastTurnAt: 2,
      session: null,
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: null,
      pending: [],
    } as unknown as ChiefThread;
    const CHIPS: MessageRow = {
      id: 'quick-replies-step',
      role: 'system',
      content: JSON.stringify({ kind: 'quick_replies', stepId: 'step', replies: ['做个计划'] }),
      createdAt: 1_795_930_470_000,
      projectId: 'p-1',
    };
    const USER: MessageRow = {
      id: 'msg-user-1',
      role: 'user',
      content: '帮我设个提醒，今天 13:40 提醒我去倒杯水喝。',
      createdAt: 1_795_930_490_000,
      projectId: 'p-1',
    };
    expect(() =>
      mapChief(ENV, {
        threads: [THREAD],
        activeThreadId: THREAD.id,
        messages: [CHIPS, USER],
      }),
    ).not.toThrow();
  });
});

describe('queued stamps and waiting turns', () => {
  const thread = (over: Partial<ChiefThread> = {}): ChiefThread =>
    ({
      id: 'chief-ttt',
      chiefId: 'chief-u1-t1',
      userId: 'u1',
      teamId: 't1',
      title: 'Coordinator',
      createdAt: 1,
      updatedAt: 1,
      lastTurnAt: null,
      session: { runtime: 'pi', id: 's1', openedAt: 1 },
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: { phase: 'chief' },
      ...over,
    }) as ChiefThread;

  test('mid-turn queued message keeps send time and keeps working row after a finished reply', () => {
    const SENT_AT = Date.UTC(2026, 10, 16, 1, 2, 3);
    const MESSAGES: MessageRow[] = [
      { id: 'first', role: 'user', content: '先看看计数', createdAt: SENT_AT - 4_000 },
      { id: 'second', role: 'user', content: '顺便看下空列', createdAt: SENT_AT },
    ];
    const secondRow = (pending: ChiefThread['pending']) =>
      mapChief(ENV, {
        threads: [thread({ pending })],
        activeThreadId: 'chief-ttt',
        messages: MESSAGES,
      }).stream?.find((item) => item.kind === 'user' && item.id === 'second');

    const unlisted = secondRow([]);
    const queued = secondRow([{ messageId: 'second', state: 'queued' }]);
    expect(unlisted).toMatchObject({ createdAt: SENT_AT });
    expect(queued).toMatchObject({ pending: 'queued', createdAt: SENT_AT });
    expect(queued?.kind === 'user' && queued.at).toBe(unlisted?.kind === 'user' && unlisted.at);

    const withReply: MessageRow[] = [
      { id: 'first', role: 'user', content: '先看看计数', createdAt: SENT_AT - 4_000 },
      {
        id: 'reply',
        role: 'assistant',
        content: [{ type: 'text', text: '看过了。' }],
        createdAt: SENT_AT - 2_000,
      },
      { id: 'second', role: 'user', content: '顺便看下空列', createdAt: SENT_AT },
    ];
    const kinds = mapChief(ENV, {
      threads: [thread({ pending: [{ messageId: 'second', state: 'queued' }] })],
      activeThreadId: 'chief-ttt',
      messages: withReply,
    }).stream?.map((item) => item.kind);
    expect(kinds).toEqual(['user', 'robot', 'streaming', 'user']);
  });

  test('a steered message acknowledged before older steers keeps chronological order', () => {
    const messages: MessageRow[] = [
      { id: 'older-1', role: 'user', content: '第一句', createdAt: 10 },
      { id: 'older-2', role: 'user', content: '第二句', createdAt: 11 },
      { id: 'newly-acked', role: 'user', content: '第三句', createdAt: 12 },
    ];
    const stream = mapChief(ENV, {
      threads: [
        thread({
          pending: [
            { messageId: 'older-1', state: 'steering' },
            { messageId: 'older-2', state: 'steering' },
          ],
        }),
      ],
      activeThreadId: 'chief-ttt',
      messages,
    }).stream;
    expect(
      stream?.flatMap((item) => (item.kind === 'user' ? [item.id] : [])),
    ).toEqual(['older-1', 'older-2', 'newly-acked']);
  });

  test('waiting turn targets user message id, handles outage machines and rerun states', () => {
    const waitingMessages: MessageRow[] = [
      { id: 'u-old', role: 'user', content: '先前那句', createdAt: 1 },
      { id: 'a-old', role: 'assistant', content: '答过了', createdAt: 2 },
      { id: 'u-wait', role: 'user', content: '停止', createdAt: 3 },
    ];
    const tQueue = (stepId: string): ChiefThread['turnQueue'] => ({
      stepId,
      position: 1,
      waitingFor: { machineId: 'mac-1', name: 'mac' },
    });

    expect(
      mapChief(ENV, {
        threads: [thread({ turnQueue: tQueue('u-wait') })],
        activeThreadId: 'chief-ttt',
        messages: waitingMessages,
      }).waitingTurn,
    ).toEqual({ messageId: 'u-wait' });

    expect(
      mapChief(ENV, {
        threads: [thread({ turnQueue: tQueue('resume-after-question') })],
        activeThreadId: 'chief-ttt',
        messages: waitingMessages.slice(0, 2),
      }).waitingTurn,
    ).toBeUndefined();

    expect(
      mapChief(ENV, {
        threads: [thread({ turnQueue: tQueue('u-asked') })],
        activeThreadId: 'chief-ttt',
        messages: [
          { id: 'u-asked', role: 'user', content: '插一句', createdAt: 1 },
          { id: 'a-new', role: 'assistant', content: '答完了', createdAt: 2 },
        ],
      }).waitingTurn,
    ).toEqual({ messageId: 'u-asked' });

    const outageChief = mapChief(
      { ...ENV, outage: { reason: 'runner-offline', model: null, retryAt: null } } as unknown as ChiefGetResponse,
      {
        threads: [
          thread({
            turnQueue: {
              stepId: 'u-wait',
              position: 1,
              waitingFor: { machineId: 'mac-1', name: 'mac-mini' },
              blocked: { kind: 'machine-offline', missing: [] },
            },
          }),
        ],
        activeThreadId: 'chief-ttt',
        messages: [],
      },
    );
    expect(outageChief.outageMachines).toEqual(['mac-mini']);

    for (const [waitingRerun, running] of [
      ['ready', true],
      ['held', undefined],
    ] as const) {
      const chief = mapChief(ENV, {
        threads: [thread({ turnRunning: false, waitingRerun, turnQueue: null })],
        activeThreadId: 'chief-ttt',
        messages: waitingMessages,
      });
      expect(chief.waitingRerun).toBe(true);
      expect(chief.running).toBe(running);
    }
  });
});

describe('segment-row projection, takeover cards, task cards, handoffs, and thread reports', () => {
  test('F4-F6 segment projection: thinking, mixed text+thinking, and folded tool pills', () => {
    const text = (t: string) => [{ type: 'text', text: t }];
    const thinking = (t: string) => [{ type: 'thinking', thinking: t }];
    const toolcall = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
      kind: 'toolcall',
      call: { id, name, arguments: {}, startedAt: 1000, ...extra },
    });

    expect(mapChiefStream([row('m1', 'assistant', thinking('想了一下'), 1)])).toEqual([
      { kind: 'thinking', text: '想了一下', id: 'm1' },
    ]);

    const mixed = mapChiefStream([
      row('m1', 'assistant', [...text('正文'), ...thinking('顺带想了想')], 1),
    ]);
    expect(mixed.map((i) => i.kind)).toEqual(['robot']);
    expect(mixed[0]).toMatchObject({ kind: 'robot', markdown: '正文' });

    const folded = mapChiefStream([
      row('m1', 'assistant', text('甲'), 1),
      row('t1', 'assistant', toolcall('c1', 'bash', { endedAt: 3000 }), 2),
      row('m2', 'assistant', text('乙'), 3),
    ]);
    expect(folded.map((i) => i.kind)).toEqual(['robot', 'robot']);
    expect(folded[0]).toEqual({ kind: 'robot', markdown: '甲', seconds: '', id: 'm1', createdAt: 1 });
    expect(folded[1]).toEqual({
      kind: 'robot',
      markdown: '乙',
      seconds: '',
      id: 'm2',
      createdAt: 3,
      tools: [{ label: 'bash', seconds: 2 }],
    });
  });

  test('request_takeover renders waiting, handed-back, and not-done cards without tool pills', () => {
    const REASON = '手机号已填写，请勾选协议并输入验证码';
    const takeover = (id: string, finished?: { text: string; isError?: boolean }): MessageRow =>
      ({
        id,
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: `c-${id}`,
            name: 'request_takeover',
            arguments: { reason: REASON },
            startedAt: NOW,
            ...(finished !== undefined
              ? {
                  endedAt: NOW + 60_000,
                  result: [{ type: 'text', text: finished.text }],
                  ...(finished.isError !== undefined ? { isError: finished.isError } : {}),
                }
              : {}),
          },
        },
        createdAt: NOW,
      }) as MessageRow;

    expect(mapChiefStream([takeover('m1')])).toContainEqual({
      kind: 'takeover',
      id: 'm1',
      reason: REASON,
      startedAt: NOW,
      endedAt: null,
      outcome: 'waiting',
    });

    const [handedBack] = mapChiefStream([takeover('m1', { text: TAKEOVER_HANDED_BACK })]).filter(
      (entry) => entry.kind === 'takeover',
    );
    expect(handedBack).toMatchObject({ outcome: 'handed-back', endedAt: NOW + 60_000 });

    for (const finished of [
      { text: 'The owner did not finish. This step is not done. Stop and tell the owner.' },
      { text: TAKEOVER_HANDED_BACK, isError: true },
    ]) {
      const [item] = mapChiefStream([takeover('m1', finished)]).filter(
        (entry) => entry.kind === 'takeover',
      );
      expect(item).toMatchObject({ outcome: 'not-done' });
    }

    const items = mapChiefStream([
      takeover('m1'),
      { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '好了' }], createdAt: NOW } as MessageRow,
    ]);
    expect(JSON.stringify(items)).not.toContain('request_takeover');
    expect(items.filter((item) => item.kind === 'takeover')).toHaveLength(1);
  });

  test('create_todo renders task cards across stored, streaming, wake, and archive states', () => {
    const CREATE = { projectId: 'p1', title: 'Enforce public-content checks', spec: 's' };
    expect(mapChiefStream([created])).toContainEqual({
      kind: 'task-card',
      todoId: 'todo-1',
      id: 'm2:task-card',
      projectId: 'proj-1',
      seq: 9,
      title: 'Enforce public-content checks',
    });

    const afterReply = mapChiefStream([
      row('u1', 'user', 'Block internal addresses in hooks and CI', NOW),
      call('m1', 'create_todo', CREATE, { id: 'todo-9' }),
      row('a1', 'assistant', 'Created #126 in cairn and forwarded your words.', NOW),
    ]);
    expect(afterReply.map((item) => item.kind)).toEqual(['user', 'robot', 'task-card']);
    expect(afterReply[2]).toEqual({
      kind: 'task-card',
      todoId: 'todo-9',
      id: 'm1:task-card',
      projectId: 'p1',
      seq: null,
      title: 'Enforce public-content checks',
    });

    expect(
      mapChiefStream([call('m1', 'create_todo', CREATE, JSON.stringify({ id: 'todo-9' }))]),
    ).toContainEqual({
      kind: 'task-card',
      todoId: 'todo-9',
      id: 'm1:task-card',
      projectId: 'p1',
      seq: null,
      title: 'Enforce public-content checks',
    });

    const wakeItems = mapChiefStream([
      row('user-wake', 'user', '[wake:settle] provenance=watch:todo-1\nTask #8 merged.', NOW),
      call('m1', 'create_todo', CREATE, { id: 'todo-9' }),
      row('a1', 'assistant', 'Opened the follow-up.', NOW),
      row('u2', 'user', 'Thanks', NOW),
    ]);
    expect(wakeItems.map((item) => item.kind)).toEqual(['task-card', 'user']);

    expect(
      mapChiefStream([
        call('m1', 'create_todo', CREATE, JSON.stringify({ id: 'todo-9', seqNum: 126, title: CREATE.title })),
      ]),
    ).toContainEqual({
      kind: 'task-card',
      todoId: 'todo-9',
      id: 'm1:task-card',
      projectId: 'p1',
      seq: 126,
      title: 'Enforce public-content checks',
    });

    const archivedSameTurn = mapChiefStream([
      row('u1', 'user', 'Summarize the requirements', NOW),
      call('m1', 'create_todo', CREATE, { id: 'todo-9' }),
      call(
        'm2',
        'archive_todos',
        { todoIds: ['todo-9'] },
        { transitioned: ['todo-9'], skipped: [], archived: ['todo-9'] },
      ),
      row('a1', 'assistant', 'Opened the research task instead.', NOW),
    ]);
    expect(archivedSameTurn.map((item) => item.kind)).toEqual(['user', 'robot']);

    const failedOrOpen = mapChiefStream([
      call('m1', 'create_todo', CREATE, { error: 'no project' }, true),
      call('m2', 'create_todo', CREATE),
      row('a1', 'assistant', 'Could not create it.', NOW),
    ]);
    expect(failedOrOpen.some((item) => item.kind === 'task-card')).toBe(false);
  });

  test('dispatch_task renders a task-card from the result record and falls back to arguments', () => {
    const args = { projectId: 'p1', title: 'Dispatch the docs task', spec: 's' };

    expect(
      mapChiefStream([
        call('m1', 'dispatch_task', args, {
          id: 'todo-d1',
          seqNum: 17,
          title: 'Docs from dispatch',
          record: { projectId: 'p-record' },
        }),
      ]),
    ).toContainEqual({
      kind: 'task-card',
      todoId: 'todo-d1',
      id: 'm1:task-card',
      projectId: 'p-record',
      seq: 17,
      title: 'Docs from dispatch',
    });

    expect(
      mapChiefStream([
        call('m2', 'dispatch_task', args, { id: 'todo-d2', record: { projectId: 'p-record' } }),
      ]),
    ).toContainEqual({
      kind: 'task-card',
      todoId: 'todo-d2',
      id: 'm2:task-card',
      projectId: 'p-record',
      seq: null,
      title: 'Dispatch the docs task',
    });

    expect(mapChiefStream([call('m3', 'dispatch_task', args, { id: 'todo-d3' })])).toContainEqual({
      kind: 'task-card',
      todoId: 'todo-d3',
      id: 'm3:task-card',
      projectId: 'p1',
      seq: null,
      title: 'Dispatch the docs task',
    });

    expect(
      mapChiefStream([call('m4', 'create_todo', args, { id: 'todo-c1' })]),
    ).toContainEqual(expect.objectContaining({ kind: 'task-card', todoId: 'todo-c1' }));

    expect(
      mapChiefStream([
        call('m5', 'dispatch_task', args, { error: 'no project' }, true),
        call('m6', 'dispatch_task', args),
      ]).some((item) => item.kind === 'task-card'),
    ).toBe(false);
  });

  test('message_todo handoff rows carry distinct ids and skip failed/pending/other calls', () => {
    const items = mapChiefStream([
      call('m1', 'message_todo', { todoId: 'todo-7', content: '再加个暗色' }, [
        { type: 'text', text: '{"ok":true}' },
      ]),
    ]);
    expect(items).toContainEqual({ kind: 'handoff', todoId: 'todo-7', id: 'm1:handoff' });
    const ids = items.map((item) => ('id' in item ? item.id : undefined));
    expect(new Set(ids).size).toBe(ids.length);

    expect(
      mapChiefStream([
        call('m1', 'message_todo', { todoId: 'todo-7', content: 'x' }, { error: 'gone' }, true),
        call('m2', 'message_todo', { todoId: 'todo-8', content: 'y' }),
        call('m3', 'create_todo', { title: 't' }, { id: 'todo-9' }),
      ]).some((item) => item.kind === 'handoff'),
    ).toBe(false);
  });

  test('deduplicates historical notice-result-<stepId> when chief-msg-<stepId> already exists', () => {
    const items = mapChiefStream([
      row('chief-msg-step-dup', 'assistant', [{ type: 'text', text: 'Done' }], 10),
      row(
        'notice-result-step-dup',
        'system',
        JSON.stringify({ kind: 'chief_notice', message: 'Done', provenance: 'wake' }),
        11,
      ),
    ]);
    const robots = items.filter((item) => item.kind === 'robot');
    expect(robots).toHaveLength(1);
    expect(robots[0]?.id).toBe('chief-msg-step-dup');
  });

  test('thread-report lines and quiet event turns', () => {
    const lineReport = {
      kind: 'thread-report',
      todoId: 't1',
      phase: 'done',
      seqNum: 3,
      title: 'Export',
    };
    expect(
      mapChiefStream([
        row('a', 'system', JSON.stringify({ ...lineReport, line: 'Short line' }), 1),
      ]),
    ).toEqual([{ ...lineReport, id: 'a', line: 'Short line' }]);
    expect(
      mapChiefStream([
        row('a', 'system', JSON.stringify({ ...lineReport, phase: 'needs-you', line: 'Which format?' }), 1),
      ]),
    ).toEqual([{ ...lineReport, phase: 'needs-you', id: 'a', line: 'Which format?' }]);

    const REPORT = {
      kind: 'thread-report',
      todoId: 'todo-1',
      phase: 'done',
      seqNum: 9,
      title: 'Repair board counts',
      wakeStepId: 'step',
    };
    for (const phase of ['done', 'failed', 'review', 'needs-you'] as const) {
      const items = mapChiefStream([
        row('report-1', 'system', JSON.stringify({ ...REPORT, phase })),
        row(
          'user-step',
          'user',
          `[wake:${phase === 'done' ? 'settle' : phase === 'failed' ? 'failed' : 'gate'}] provenance=watch:todo-1\nInternal task reporting instructions`,
        ),
        row('tool', 'assistant', {
          kind: 'toolcall',
          call: { id: 'call-1', name: 'machines', arguments: {}, result: [] },
        }),
        row('thinking', 'assistant', [{ type: 'thinking', thinking: 'checking' }]),
        row('reply', 'assistant', 'The worker result has been checked.'),
      ]);
      expect(items).toEqual([{ ...REPORT, phase, id: 'report-1' }]);
    }

    expect(
      mapChiefStream([
        row('invalid-phase', 'system', JSON.stringify({ ...REPORT, phase: 'building' })),
        row('missing-task', 'system', JSON.stringify({ kind: 'thread-report', phase: 'done' })),
        row('invalid-json', 'system', '{"kind":"thread-report"'),
      ]),
    ).toEqual([]);

    const resumed = mapChiefStream([
      row('owner', 'user', 'Fix the keyboard'),
      row('user-failed-wake', 'user', '[wake:failed] provenance=watch:other\nCheck a failure'),
      row('wake-reply', 'assistant', 'Checking the failure.'),
      row('user-resumed', 'system', ''),
      row('resumed-reply', 'assistant', 'Started task 169.'),
    ]);
    expect(resumed.map((item) => item.kind)).toEqual(['user', 'robot']);
    expect(resumed[1]).toMatchObject({ markdown: 'Started task 169.' });

    const sealedWakeCard = mapChiefStream([
      row('user-wake', 'user', '[wake:failed] provenance=watch:other'),
      row('created', 'assistant', {
        kind: 'toolcall',
        call: { id: 'create', name: 'create_todo', arguments: {}, result: { id: 'todo-1' } },
      }),
      row('user-resumed', 'system', ''),
      row('reply', 'assistant', 'Continuing your answer.'),
    ]);
    expect(sealedWakeCard.map((item) => item.kind)).toEqual(['task-card', 'robot']);

    const timedWake = mapChiefStream([
      row('user-reminder', 'user', '[wake:wake] provenance=wake:w1\nCheck task progress'),
      row('wake-reply', 'assistant', 'Nothing new.'),
      { ...row('user-next', 'user', 'How is it going?'), origin: 'user' },
      row('reply', 'assistant', 'Still running.'),
    ]);
    expect(timedWake.map((item) => item.kind)).toEqual(['user', 'robot']);
    expect(timedWake[1]).toMatchObject({ markdown: 'Still running.' });

    const noticeAndAsk = mapChiefStream([
      row('user-step', 'user', '[wake:failed] provenance=watch:todo-1\nThe task failed.'),
      row(
        'notice',
        'system',
        JSON.stringify({
          kind: 'chief_notice',
          message: '#9 needs another machine.',
          provenance: 'watch:todo-1',
        }),
      ),
      row(
        'ask-1',
        'assistant',
        JSON.stringify({
          kind: 'ask_user_question',
          requestId: 'ask-1',
          status: 'pending',
          questions: [{ header: 'Next', question: 'Retry?', options: [{ label: 'Retry' }] }],
          answers: null,
          provenance: 'watch:todo-1',
        }),
      ),
      row('reply', 'assistant', 'Asked the user.'),
    ]);
    expect(noticeAndAsk.map((item) => item.kind)).toEqual(['robot', 'question']);
    expect(noticeAndAsk[0]).toMatchObject({ markdown: '#9 needs another machine.' });

    const beforeWake = mapChiefStream([
      { ...row('user-1', 'user', 'Check the board'), origin: 'user' },
      row('tool', 'assistant', {
        kind: 'toolcall',
        call: { id: 'call-1', name: 'todos', arguments: {}, result: [] },
      }),
      row('report', 'system', JSON.stringify(REPORT)),
      row('reply', 'assistant', 'The board is fine.'),
      row('user-step', 'user', '[wake:settle] provenance=watch:todo-1\nThe task is done.'),
      row('wake-reply', 'assistant', 'The result has been confirmed.'),
    ]);
    expect(beforeWake.map((item) => item.kind)).toEqual(['user', 'thread-report', 'robot']);
    expect(beforeWake[2]).toMatchObject({ markdown: 'The board is fine.', tools: [{ label: 'todos' }] });

    const midWakeOwner = mapChiefStream([
      row('user-wake', 'user', '[wake:failed] provenance=watch:todo-1\nThe task failed.'),
      row('posted-1', 'user', 'Also check the relay'),
      row('wake-text', 'assistant', 'Checking machines.'),
      row('user-posted-1', 'user', 'Also check the relay'),
      row('reply', 'assistant', 'The relay is up.'),
    ]);
    expect(midWakeOwner.map((item) => item.kind)).toEqual(['user', 'robot', 'robot']);
    expect(midWakeOwner[2]).toMatchObject({ markdown: 'The relay is up.' });
  });
});

describe('a notice and the same answer restated show once', () => {
  const notice = (id: string, message: string) =>
    row(id, 'system', JSON.stringify({ kind: 'chief_notice', message, provenance: 'wake' }));

  test('a notice followed by the closing restatement keeps only the notice', () => {
    const items = mapChiefStream([
      { ...row('user-1', 'user', '1+1?'), origin: 'user' },
      notice('n1', '2'),
      call('notify', 'notify_user', { message: '2' }, []),
      row('close', 'assistant', 'The answer is 2.'),
    ]);
    expect(items.map((item) => item.kind)).toEqual(['user', 'robot']);
    expect(items[1]).toMatchObject({ markdown: '2' });
  });

  test('a notice, real tool work, then the answer shows both', () => {
    const items = mapChiefStream([
      { ...row('user-1', 'user', 'Look up the version'), origin: 'user' },
      notice('n1', 'Looking it up.'),
      call('bash', 'bash', { command: 'curl' }, []),
      row('answer', 'assistant', 'The latest version is 2.1.'),
    ]);
    expect(items.filter((item) => item.kind === 'robot').map((item) => item.markdown)).toEqual([
      'Looking it up.',
      'The latest version is 2.1.',
    ]);
  });

  test('a notice sent beside real work in one model message keeps the later answer', () => {
    const items = mapChiefStream([
      { ...row('user-1', 'user', 'Look up the version', 50), origin: 'user' },
      { ...call('notify', 'notify_user', { message: 'Looking it up.' }, []), createdAt: 100 },
      { ...call('search', 'web_search', { query: 'version' }, []), createdAt: 100 },
      row(
        'n1',
        'system',
        JSON.stringify({ kind: 'chief_notice', message: 'Looking it up.', provenance: 'wake' }),
        150,
      ),
      row('answer', 'assistant', 'The latest version is 2.1.', 200),
    ]);
    expect(items.filter((item) => item.kind === 'robot').map((item) => item.markdown)).toEqual([
      'Looking it up.',
      'The latest version is 2.1.',
    ]);
  });

  test('a forwarded task notice does not hide the Coordinator text after it', () => {
    const items = mapChiefStream([
      row(
        'n1',
        'system',
        JSON.stringify({ kind: 'chief_notice', message: 'Task done.', provenance: 'watch:todo-1' }),
      ),
      row('later', 'assistant', 'See [docs](https://example.com/docs).'),
    ]);
    expect(items.filter((item) => item.kind === 'robot').map((item) => item.markdown)).toEqual([
      'Task done.',
      'See [docs](https://example.com/docs).',
    ]);
  });

  test('the next user message gets its own answer after a notice', () => {
    const items = mapChiefStream([
      { ...row('user-1', 'user', '1+1?'), origin: 'user' },
      notice('n1', '2'),
      { ...row('user-2', 'user', '2+2?', 200), origin: 'user' },
      row('reply-2', 'assistant', '4', 300),
    ]);
    expect(items.filter((item) => item.kind === 'robot').map((item) => item.markdown)).toEqual([
      '2',
      '4',
    ]);
  });
});

describe('a message sent while a turn is still writing does not end that turn', () => {
  const FIRST = 'CzyJuW8IdPrT2LuddSbv_';
  const SECOND = 'dkFnM1ha3n-SmdvOsrPC';
  const WAKE = 'w4keTurn_7Yb-0settle';
  const native = (step: string, part: string) => `native-store_one:${step}-${part}`;
  const modelCall = (step: string, entry: number, at: number) =>
    row(native(step, `m${entry}`), 'assistant', { kind: 'modelCall', model: 'm', usage: null }, at);
  const text = (step: string, entry: number, words: string, at: number) =>
    row(native(step, `e${entry}`), 'assistant', [{ type: 'text', text: words }], at);
  const tool = (id: string, name: string, at: number): MessageRow => ({
    ...call(`native-store_one:${id}`, name, {}, 'ok'),
    createdAt: at,
  });
  const owner = (id: string, words: string, at: number): MessageRow => ({
    ...row(id, 'user', words, at),
    origin: 'user',
  });
  const prompt = (step: string, words: string, at: number): MessageRow => ({
    ...row(`user-${step}`, 'user', words, at),
    origin: 'task-prompt',
  });
  const imPrompt = (step: string, at: number) =>
    prompt(step, '[wake:wake] provenance=im:wechat:conn-1:chat-1\nThe owner wrote on WeChat.', at);
  const robots = (rows: MessageRow[]) =>
    mapChiefStream(rows).flatMap((item) =>
      item.kind === 'robot' ? [{ text: item.markdown, tools: item.tools?.length ?? 0 }] : [],
    );

  test('a WeChat message sent after a lookup finished leaves the lookup tag on the reply being written', () => {
    const rows = [
      owner(`im-wechat-${FIRST}`, 'What tasks are running?', 1_000),
      imPrompt(FIRST, 1_010),
      modelCall(FIRST, 1, 1_100),
      tool('call-1', 'list_todos', 3_000),
      modelCall(FIRST, 2, 3_200),
      owner(`im-wechat-${SECOND}`, 'And what time is it?', 4_000),
      text(FIRST, 2, 'Two tasks are running.', 6_000),
      imPrompt(SECOND, 6_100),
      modelCall(SECOND, 1, 6_200),
      text(SECOND, 1, 'It is 3pm.', 7_000),
    ];
    expect(mapChiefStream(rows).map((item) => item.kind)).toEqual([
      'user',
      'user',
      'robot',
      'robot',
    ]);
    expect(robots(rows)).toEqual([
      { text: 'Two tasks are running.', tools: 1 },
      { text: 'It is 3pm.', tools: 0 },
    ]);
  });

  test('a message typed on the web keeps the tag on the reply before its own turn has written anything', () => {
    const waiting = [
      owner(FIRST, 'What tasks are running?', 1_000),
      modelCall(FIRST, 1, 1_100),
      tool('call-1', 'list_todos', 3_000),
      modelCall(FIRST, 2, 3_200),
      owner(SECOND, 'And what time is it?', 4_000),
      text(FIRST, 2, 'Two tasks are running.', 6_000),
    ];
    expect(robots(waiting)).toEqual([{ text: 'Two tasks are running.', tools: 1 }]);
    expect(
      robots([...waiting, modelCall(SECOND, 1, 6_200), text(SECOND, 1, 'It is 3pm.', 7_000)]),
    ).toEqual([
      { text: 'Two tasks are running.', tools: 1 },
      { text: 'It is 3pm.', tools: 0 },
    ]);
  });

  test('a message sent during a quiet event turn does not reveal the rest of that turn', () => {
    const rows = [
      prompt(WAKE, '[wake:settle] provenance=watch:todo-1\nTask settled.', 1_000),
      modelCall(WAKE, 1, 1_100),
      tool('call-1', 'list_todos', 3_000),
      modelCall(WAKE, 2, 3_200),
      owner(`im-wechat-${SECOND}`, 'What time is it?', 4_000),
      text(WAKE, 2, 'Nothing to tell the owner.', 6_000),
      imPrompt(SECOND, 6_100),
      modelCall(SECOND, 1, 6_200),
      text(SECOND, 1, 'It is 3pm.', 7_000),
    ];
    expect(robots(rows)).toEqual([{ text: 'It is 3pm.', tools: 0 }]);
  });

  test('a web message queued behind a quiet event turn still shows its own reply', () => {
    const rows = [
      owner(FIRST, 'What tasks are running?', 1_000),
      modelCall(FIRST, 1, 1_100),
      owner(SECOND, 'And what time is it?', 2_000),
      text(FIRST, 1, 'Two tasks are running.', 3_000),
      prompt(WAKE, '[wake:settle] provenance=watch:todo-1\nTask settled.', 3_100),
      modelCall(WAKE, 1, 3_200),
      text(WAKE, 1, 'Nothing to tell the owner.', 4_000),
      modelCall(SECOND, 1, 4_200),
      text(SECOND, 1, 'It is 3pm.', 5_000),
    ];
    expect(robots(rows).map((item) => item.text)).toEqual(['Two tasks are running.', 'It is 3pm.']);
  });

  test('a message sent between a notice and its closing restatement keeps the restatement hidden', () => {
    const rows = [
      owner(`im-wechat-${FIRST}`, '1+1?', 1_000),
      imPrompt(FIRST, 1_010),
      modelCall(FIRST, 1, 1_100),
      tool('call-1', 'notify_user', 2_000),
      row(
        'n1',
        'system',
        JSON.stringify({ kind: 'chief_notice', message: '2', provenance: 'wake' }),
        2_050,
      ),
      modelCall(FIRST, 2, 2_100),
      owner(`im-wechat-${SECOND}`, '2+2?', 2_500),
      text(FIRST, 2, 'The answer is 2.', 3_000),
      imPrompt(SECOND, 3_100),
      modelCall(SECOND, 1, 3_200),
      text(SECOND, 1, '4', 4_000),
    ];
    expect(robots(rows).map((item) => item.text)).toEqual(['2', '4']);
  });

  test('a message steered into a quiet event turn still shows the reply written after it', () => {
    const rows = [
      prompt(WAKE, '[wake:settle] provenance=watch:todo-1\nTask settled.', 1_000),
      modelCall(WAKE, 1, 1_100),
      owner('steer-9', 'What time is it?', 2_000),
      tool('call-1', 'list_todos', 3_000),
      modelCall(WAKE, 2, 3_200),
      text(WAKE, 2, 'It is 3pm.', 4_000),
    ];
    expect(robots(rows).map((item) => item.text)).toEqual(['It is 3pm.']);
  });

  test('worker-attach deliverables stay visible after quiet event turns and chief_notice, and resolve for inline HTML preview', () => {
    const htmlToken =
      '![oar-ff8eb99f5018bf5d3db914f6bc35b920.html](attachment:team-1/oar-ff8eb99f5018bf5d3db914f6bc35b920.html)';
    const afterQuietWake = [
      owner(FIRST, '请派 worker 生成验收报告', 1_000),
      text(FIRST, 1, '已派发任务。', 1_500),
      prompt(WAKE, '[wake:wake] provenance=watch:todo-other\nSilent check.', 2_000),
      row('worker-attach-oar-1', 'assistant', htmlToken, 3_000),
    ];
    const streamAfterQuietWake = mapChiefStream(afterQuietWake);
    expect(
      streamAfterQuietWake.some(
        (item) => item.kind === 'robot' && item.id === 'worker-attach-oar-1' && item.markdown === htmlToken,
      ),
    ).toBe(true);

    const afterNotice = [
      owner(FIRST, '先做个提醒', 1_000),
      row(
        'n-notice',
        'system',
        JSON.stringify({ kind: 'chief_notice', message: '已记下', provenance: 'user' }),
        1_200,
      ),
      row('worker-attach-oar-2', 'assistant', htmlToken, 2_000),
      text('wake-reply', 1, '验收报告已完成。', 2_100),
    ];
    const streamAfterNotice = mapChiefStream(afterNotice);
    const surfaced = streamAfterNotice.find(
      (item) => item.kind === 'robot' && item.id === 'worker-attach-oar-2',
    );
    expect(surfaced).toMatchObject({
      kind: 'robot',
      id: 'worker-attach-oar-2',
      markdown: htmlToken,
    });
    expect(
      resolveLatestInlineHtml(
        streamAfterNotice.map((item, i) => ({
          id: item.kind === 'robot' ? (item.id ?? String(i)) : String(i),
          markdown: item.kind === 'robot' && item.plain === undefined ? item.markdown : undefined,
        })),
      ),
    ).toEqual({
      id: 'worker-attach-oar-2',
      attachmentKey: 'team-1/oar-ff8eb99f5018bf5d3db914f6bc35b920.html',
    });
  });
});

