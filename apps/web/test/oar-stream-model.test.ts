import type { StreamRecord } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  coalesceStreamDisplayItems,
  displayItemOfStreamRecord,
  mergeStreamRecords,
  nextStreamAfterSeq,
  settleStreamToolItems,
  streamBadgeStatusOf,
  workerChipStatusOf,
} from '../src/oar/stream-model.js';

function record(kind: StreamRecord['kind'], payload: unknown, globalSeq = 1): StreamRecord {
  return {
    sessionId: 'session-1',
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: globalSeq * 10,
    globalSeq,
    kind,
    payload,
  };
}

describe('displayItemOfStreamRecord', () => {
  it('maps user, assistant, and thinking payloads into display text without losing streaming state', () => {
    expect(displayItemOfStreamRecord(record('user', { text: '继续' }))).toMatchObject({
      kind: 'user',
      text: '继续',
      markdown: '继续',
      title: null,
      status: null,
    });

    expect(
      displayItemOfStreamRecord(
        record('assistant', {
          status: 'streaming',
          content: [
            { type: 'text', text: '先查仓库。' },
            { type: 'text', text: '再给结论。' },
          ],
        }),
      ),
    ).toMatchObject({
      kind: 'assistant',
      text: '先查仓库。再给结论。',
      markdown: '先查仓库。再给结论。',
      status: 'streaming',
    });

    expect(
      displayItemOfStreamRecord(record('thinking', { delta: { text: '先读失败日志' } })),
    ).toMatchObject({
      kind: 'thinking',
      text: '先读失败日志',
    });
  });

  it('shows a forwarded worker prompt as the owner words, without the wrapper markers', () => {
    const prompt =
      '[Forwarded verbatim from the owner]\n> 请在 tiny 项目里加一个 sub(a,b)\n>\n> 做完提交到任务分支。\n[End of forwarded owner message]';
    expect(displayItemOfStreamRecord(record('user', { text: prompt }))).toMatchObject({
      kind: 'user',
      text: '请在 tiny 项目里加一个 sub(a,b)\n\n做完提交到任务分支。',
      markdown: '请在 tiny 项目里加一个 sub(a,b)\n\n做完提交到任务分支。',
    });
  });

  it('strips legacy [Owner attachments from this message] marker while keeping forwarded attachment tokens', () => {
    const steered =
      '请排查这个问题\n\n[Owner attachments from this message]\n![shot.png](attachment:t1/s1.png)';
    expect(displayItemOfStreamRecord(record('user', { text: steered }))).toMatchObject({
      kind: 'user',
      text: '请排查这个问题\n\n![shot.png](attachment:t1/s1.png)',
      markdown: '请排查这个问题\n\n![shot.png](attachment:t1/s1.png)',
    });
  });

  it('maps tool calls with name, input, output, and an inferred terminal status', () => {
    const input = { path: 'README.md' };
    const output = { content: 'README 已读取' };
    expect(
      displayItemOfStreamRecord(
        record('tool', {
          name: 'read_file',
          input,
          result: output,
          endedAt: 100,
        }),
      ),
    ).toMatchObject({
      kind: 'tool',
      name: 'read_file',
      title: 'read_file',
      input,
      output,
      text: 'README 已读取',
      status: 'done',
      isError: false,
    });

    expect(
      displayItemOfStreamRecord(
        record('tool', { toolCall: { name: 'write_file', input: { path: 'a.ts' } } }),
      ),
    ).toMatchObject({
      kind: 'tool',
      name: 'write_file',
      input: { path: 'a.ts' },
      status: 'running',
    });
  });

  it('maps daemon stage=ended tool records to done or failed', () => {
    // The daemon stream-mapper strips the original `kind` and tags terminal tool
    // events with `stage: 'ended'`; a record with no output, result, or error must
    // still resolve to a terminal status instead of staying "running".
    expect(
      displayItemOfStreamRecord(
        record('tool', { frameType: 'native', stage: 'ended', callId: 'c1', tool: 'read_file' }),
      ),
    ).toMatchObject({
      kind: 'tool',
      callId: 'c1',
      name: 'read_file',
      status: 'done',
      isError: false,
    });

    expect(
      displayItemOfStreamRecord(
        record('tool', {
          frameType: 'native',
          stage: 'ended',
          callId: 'c2',
          tool: 'read_file',
          error: 'permission denied',
        }),
      ),
    ).toMatchObject({
      kind: 'tool',
      callId: 'c2',
      name: 'read_file',
      status: 'failed',
      isError: true,
    });

    // Non-terminal stage records from the same mapper must keep running.
    expect(
      displayItemOfStreamRecord(
        record('tool', { frameType: 'native', stage: 'started', callId: 'c3', tool: 'read_file' }),
      ),
    ).toMatchObject({ kind: 'tool', callId: 'c3', status: 'running' });
  });

  it('maps structured question cards and infers pending or answered state', () => {
    const pending = displayItemOfStreamRecord(
      record('question', {
        requestId: 'q-1',
        questions: [
          {
            header: '方向',
            question: '先做哪一种？',
            multiSelect: false,
            options: [{ label: '小步落地', description: '先补数据层', recommended: true }],
          },
        ],
        answers: null,
      }),
    );
    expect(pending).toMatchObject({
      kind: 'question',
      requestId: 'q-1',
      title: '方向',
      text: '先做哪一种？',
      status: 'pending',
      questions: [
        {
          header: '方向',
          question: '先做哪一种？',
          multiSelect: false,
          options: [{ label: '小步落地', description: '先补数据层', recommended: true }],
        },
      ],
      answers: null,
    });

    const answered = displayItemOfStreamRecord(
      record('question', {
        requestId: 'q-2',
        question: '是否继续？',
        answers: [{ header: '方向', choices: ['小步落地'] }],
      }),
    );
    expect(answered).toMatchObject({
      kind: 'question',
      status: 'answered',
      answers: [{ header: '方向', choices: ['小步落地'], text: null }],
    });

    const cancelled = displayItemOfStreamRecord(
      record('question', {
        requestId: 'q-3',
        question: '是否继续？',
        cancelKind: 'superseded_by_message',
        cancelReason: 'closed by message',
      }),
    );
    expect(cancelled).toMatchObject({
      kind: 'question',
      status: 'cancelled',
      cancelKind: 'superseded_by_message',
      cancelReason: 'closed by message',
    });
  });

  it('maps approvals and usage counters into structured fields', () => {
    expect(
      displayItemOfStreamRecord(
        record('approval', {
          requestId: 'approval-1',
          action: 'send_email',
          description: '给 ian 发送周报',
          decision: 'allow-once',
        }),
      ),
    ).toMatchObject({
      kind: 'approval',
      requestId: 'approval-1',
      action: 'send_email',
      title: 'send_email',
      text: '给 ian 发送周报',
      decision: 'allow-once',
      status: 'answered',
    });

    expect(
      displayItemOfStreamRecord(
        record('usage', {
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 2,
            cache_write_input_tokens: 1,
            cost_total: 0.02,
          },
        }),
      ),
    ).toMatchObject({
      kind: 'usage',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      totalTokens: null,
      costUsd: 0.02,
    });
  });

  it('maps errors, lifecycle states, raw records, and checkpoint frames as inspectable rows', () => {
    expect(
      displayItemOfStreamRecord(
        record('error', { code: 'rate_limited', error: { message: '模型额度已满' } }),
      ),
    ).toMatchObject({
      kind: 'error',
      code: 'rate_limited',
      text: '模型额度已满',
      status: 'failed',
    });

    expect(displayItemOfStreamRecord(record('lifecycle', { state: 'warm_idle' }))).toMatchObject({
      kind: 'lifecycle',
      state: 'warm_idle',
      title: 'warm_idle',
      status: 'warm_idle',
    });

    expect(
      displayItemOfStreamRecord(record('raw', { event: 'turn_started', seq: 0 }, 8)),
    ).toMatchObject({
      kind: 'raw',
      recordKind: 'raw',
      title: 'raw',
      text: '{"event":"turn_started","seq":0}',
    });

    expect(
      displayItemOfStreamRecord(record('checkpoint', { state: { folded: true } }, 9)),
    ).toMatchObject({
      kind: 'raw',
      recordKind: 'checkpoint',
      title: 'checkpoint',
    });
  });

  it('understands the observed OAR runtime event spellings', () => {
    expect(
      displayItemOfStreamRecord(
        record('user', {
          kind: 'user_message',
          input: '把结果发我',
          inputId: 'input-1',
          agentPath: ['worker-a'],
        }),
      ),
    ).toMatchObject({
      kind: 'user',
      text: '把结果发我',
      agentPath: ['worker-a'],
    });

    expect(
      displayItemOfStreamRecord(
        record('thinking', {
          kind: 'reasoning',
          messageId: 'message-1',
          content: { kind: 'text', text: '先核对输入' },
        }),
      ),
    ).toMatchObject({
      kind: 'thinking',
      text: '先核对输入',
      messageId: 'message-1',
    });

    const content = [{ type: 'text', text: 'pytest passed' }];
    expect(
      displayItemOfStreamRecord(
        record('tool', {
          kind: 'tool_call_ended',
          callId: 'call-1',
          content,
          result: 'failed',
        }),
      ),
    ).toMatchObject({
      kind: 'tool',
      callId: 'call-1',
      output: content,
      text: 'pytest passed',
      status: 'failed',
      isError: true,
    });

    expect(
      displayItemOfStreamRecord(
        record('tool', {
          kind: 'tool_call_progress',
          callId: 'call-1',
          outputDelta: 'partial out',
        }),
      ),
    ).toMatchObject({
      kind: 'tool',
      callId: 'call-1',
      output: 'partial out',
      text: 'partial out',
      status: 'running',
    });

    expect(
      displayItemOfStreamRecord(
        record('usage', {
          kind: 'usage',
          usage: {
            tokens: { input: 7, output: 3, reasoning: 1 },
            total: { input: 20, output: 9, reasoning: 4, cacheRead: 2, cacheWrite: 1 },
          },
        }),
      ),
    ).toMatchObject({
      kind: 'usage',
      inputTokens: 7,
      outputTokens: 3,
      reasoningTokens: 1,
      cacheReadTokens: null,
      cacheWriteTokens: null,
    });

    expect(
      displayItemOfStreamRecord(
        record('usage', { kind: 'usage', usage: { total: { input: 20, output: 9 } } }),
      ),
    ).toMatchObject({ kind: 'usage', inputTokens: 20, outputTokens: 9 });

    expect(
      displayItemOfStreamRecord(
        record('error', {
          kind: 'turn_ended',
          outcome: { kind: 'failed', failure: 'quota', reason: '额度窗口已满' },
        }),
      ),
    ).toMatchObject({
      kind: 'error',
      code: 'quota',
      text: '额度窗口已满',
      status: 'failed',
    });

    expect(
      displayItemOfStreamRecord(
        record('lifecycle', { kind: 'compaction_started', trigger: 'auto' }),
      ),
    ).toMatchObject({
      kind: 'lifecycle',
      state: 'compaction_started',
      title: 'compaction_started',
    });
  });

  it('preserves approval decisions carried by question options', () => {
    const item = displayItemOfStreamRecord(
      record('question', {
        questions: [
          {
            header: '审批',
            question: '允许发送吗？',
            options: [{ label: '允许一次', decision: 'allow-once' }],
          },
        ],
      }),
    );
    if (item.kind !== 'question') throw new Error('expected a question display item');
    expect(item.questions[0]?.options[0]).toMatchObject({
      label: '允许一次',
      decision: 'allow-once',
    });
  });

  it('never throws on null, primitive, circular, or throwing malformed payloads', () => {
    for (const payload of [null, undefined, 1, false, [], { unexpected: 'shape' }]) {
      expect(() => displayItemOfStreamRecord(record('assistant', payload))).not.toThrow();
    }

    const circular: { self?: unknown } = {};
    circular.self = circular;
    const circularItem = displayItemOfStreamRecord(record('raw', circular));
    expect(circularItem.kind).toBe('raw');
    expect(circularItem.text).toContain('[Circular]');

    const throwing = {};
    Object.defineProperty(throwing, 'text', {
      enumerable: true,
      get() {
        throw new Error('bad getter');
      },
    });
    expect(() => displayItemOfStreamRecord(record('assistant', throwing))).not.toThrow();
    expect(displayItemOfStreamRecord(record('assistant', throwing)).text).toBe('');
  });
});

describe('coalesceStreamDisplayItems', () => {
  it('never renders a half-written HAND_BACK tag while the reply streams in', () => {
    const own = '已修好。';
    const frames = (full: string, status: 'running' | 'done') =>
      [...full].map((_, i) => {
        const chunks = [...full.slice(0, i + 1)].map((text, n) =>
          displayItemOfStreamRecord(record('assistant', { text }, n + 1)),
        );
        return coalesceStreamDisplayItems(chunks, status)
          .filter((item) => item.kind === 'assistant')
          .map((item) => item.markdown)
          .join('');
      });
    for (const protocol of [
      'HAND_BACK: 理由\nHAND_BACK_SCOPE: whole',
      '**HAND_BACK:** 理由 **HAND_BACK_SCOPE:** part',
      '- `HAND_BACK_FOLLOW_UP`: 跟进',
      '> HAND_BACK_SCOPE: part',
    ]) {
      for (const frame of frames(`${own}\n${protocol}`, 'running')) {
        expect(own.startsWith(frame.trim()), JSON.stringify(frame)).toBe(true);
      }
    }
    expect(frames(`${own}\n接着写`, 'running').at(-1)).toBe(`${own}\n接着写`);
    expect(frames(`${own}\nH`, 'running').at(-1)).toBe(own);
    expect(frames(`${own}\nH`, 'done').at(-1)).toBe(`${own}\nH`);
  });

  it("never shows a worker's HAND_BACK protocol lines, one line or several, streamed in chunks", () => {
    const oneLine =
      'HAND_BACK: 需要另一个仓库的权限 HAND_BACK_FOLLOW_UP: 在 billing 仓库加导出 HAND_BACK_SCOPE: whole';
    const shown = (...chunks: string[]) =>
      coalesceStreamDisplayItems(
        chunks.map((text, i) => displayItemOfStreamRecord(record('assistant', { text }, i + 1))),
      ).filter((item) => item.kind === 'assistant');
    expect(shown(oneLine)).toEqual([]);
    expect(shown('HAND_BACK: 需要另一个', '仓库的权限\nHAND_BACK_SCOPE: whole')).toEqual([]);
    const multi = shown(
      '登录已修好。\n',
      'HAND_BACK: 账单导出属于 billing\nHAND_BACK_FOLLOW_UP: 加月度导出\nHAND_BACK_SCOPE: part',
    );
    expect(multi).toHaveLength(1);
    expect(multi[0]).toMatchObject({ markdown: '登录已修好。', text: '登录已修好。' });
    expect(shown('**HAND_BACK:** 理由 **HAND_BACK_SCOPE:** whole')).toEqual([]);
    expect(shown('文档里写 HAND_BACK: 是协议行')[0]?.markdown).toBe('文档里写 HAND_BACK: 是协议行');
  });

  it('shows a sent prompt once when the runtime echoes it back as a user message', () => {
    const input = '在当前工作目录新建文件 hello.txt\n完成后用 cat 验证。';
    const items = coalesceStreamDisplayItems(
      [
        record('user', { requestId: 'r1', control: 'prompt', input, inputId: 'i1' }, 5),
        record('lifecycle', { event: 'control_accepted', requestId: 'r1' }, 6),
        record('user', { event: 'user_message', frameType: 'message_start', input }, 12),
        record('assistant', { text: '已创建 hello.txt' }, 20),
        record('user', { requestId: 'r2', control: 'steer', input: '再确认一次' }, 30),
        record('user', { event: 'user_message', frameType: 'message_start', input: '再确认一次' }, 31),
        record('user', { event: 'user_message', frameType: 'message_start', input: '历史里的消息' }, 40),
      ].map(displayItemOfStreamRecord),
    );
    expect(items.filter((item) => item.kind === 'user').map((item) => item.text)).toEqual([
      input,
      '再确认一次',
      '历史里的消息',
    ]);
  });

  it('shows a follow-up recorded with its client message id once, not again as the resumed runtime\'s prompt or echo', () => {
    const items = coalesceStreamDisplayItems(
      [
        record('user', { event: 'user_message', frameType: 'message_start', input: '修好它' }, 1),
        record('assistant', { text: '已修好' }, 2),
        // as a verify stack records it: the server's copy at the settled epoch, then the resumed runtime's prompt and echo
        record('user', { text: '再加个测试', clientMessageId: 'cm-2' }, 3),
        record('user', { requestId: 'r2', control: 'prompt', input: '再加个测试', inputId: 'i2' }, 4),
        record('user', { event: 'user_message', frameType: 'message_start', input: '再加个测试' }, 5),
        record('assistant', { text: '已加上' }, 6),
      ].map(displayItemOfStreamRecord),
    );
    expect(items.filter((item) => item.kind === 'user').map((item) => item.text)).toEqual([
      '修好它',
      '再加个测试',
    ]);
  });

  const item = (kind: StreamRecord['kind'], payload: unknown, globalSeq: number) =>
    displayItemOfStreamRecord(record(kind, payload, globalSeq));

  it('merges adjacent assistant chunks of one turn into one intact reply across L3 records', () => {
    const coalesced = coalesceStreamDisplayItems([
      item('assistant', { text: 'Linux ' }, 1),
      item('usage', { kind: 'usage', usage: { total: { input: 12, output: 3 } } }, 2),
      item('assistant', { text: '6.12.118+deb13-cloud-amd64 x86_6' }, 3),
      item('lifecycle', { state: 'app_service_request' }, 4),
      item('assistant', { text: '4\ntw-dev' }, 5),
    ]);
    expect(coalesced).toHaveLength(1);
    expect(coalesced[0]).toMatchObject({
      kind: 'assistant',
      markdown: 'Linux 6.12.118+deb13-cloud-amd64 x86_64\ntw-dev',
      text: 'Linux 6.12.118+deb13-cloud-amd64 x86_64\ntw-dev',
    });
  });

  it('keeps real boundaries: user, tool, question, approval, error and a different message id', () => {
    const boundaries = [
      item('assistant', { text: 'a' }, 1),
      item('user', { text: 'b' }, 2),
      item('assistant', { text: 'c' }, 3),
      item('tool', { name: 'read_file', callId: 'c1', stage: 'ended' }, 4),
      item('assistant', { text: 'd' }, 5),
      item('question', { question: '继续？' }, 6),
      item('assistant', { text: 'e' }, 7),
      item('approval', { action: 'run', decision: 'allow-once' }, 8),
      item('assistant', { text: 'f' }, 9),
      item('error', { text: 'failed' }, 10),
      item('assistant', { text: 'g', messageId: 'm-1' }, 11),
      item('assistant', { text: 'h', messageId: 'm-2' }, 12),
    ];
    expect(coalesceStreamDisplayItems(boundaries).map((entry) => entry.kind)).toEqual([
      'assistant',
      'user',
      'assistant',
      'tool',
      'assistant',
      'question',
      'assistant',
      'approval',
      'assistant',
      'error',
      'assistant',
      'assistant',
    ]);
  });

  it('treats a null message id on an adjacent chunk as the same turn', () => {
    const coalesced = coalesceStreamDisplayItems([
      item('assistant', { text: '上半', messageId: 'm-1' }, 1),
      item('assistant', { text: '下半' }, 2),
    ]);
    expect(coalesced).toHaveLength(1);
    expect(coalesced[0]).toMatchObject({ kind: 'assistant', markdown: '上半下半' });
  });

  it('merges thinking chunks and a started/ended tool pair', () => {
    const coalesced = coalesceStreamDisplayItems([
      item('thinking', { delta: { text: '先读' } }, 1),
      item('thinking', { delta: { text: '日志' } }, 2),
      item('tool', { kind: 'tool_call_started', callId: 'call-1', name: 'read_file', input: { path: 'a' } }, 3),
      item('tool', { kind: 'tool_call_ended', callId: 'call-1', output: 'ok' }, 4),
    ]);
    expect(coalesced).toHaveLength(2);
    expect(coalesced[0]).toMatchObject({ kind: 'thinking', text: '先读日志' });
    expect(coalesced[1]).toMatchObject({
      kind: 'tool',
      callId: 'call-1',
      name: 'read_file',
      input: { path: 'a' },
      output: 'ok',
      status: 'done',
    });
  });

  it('settles running tools only for a terminal turn', () => {
    const running = item('tool', { kind: 'tool_call_started', callId: 'call-1', name: 'run' }, 1);
    expect(settleStreamToolItems([running], null)).toEqual([running]);
    expect(settleStreamToolItems([running], 'running')).toEqual([running]);
    expect(settleStreamToolItems([running], 'done')[0]).toMatchObject({ status: 'done' });
    expect(settleStreamToolItems([running], 'failed')[0]).toMatchObject({ status: 'failed' });
    expect(settleStreamToolItems([running], 'cancelled')[0]).toMatchObject({
      status: 'cancelled',
    });
  });
});

describe('OAR incremental stream polling window', () => {
  const seq = (n: number, text = `record ${n}`) => record('assistant', { text }, n);

  it('merges overlapping pages by globalSeq and orders the host-global stream', () => {
    const existing = [seq(3, 'old three'), seq(1)];
    const incoming = [seq(4), seq(2), seq(3, 'fresh three')];
    const merged = mergeStreamRecords(existing, incoming);
    expect(merged.map((row) => row.globalSeq)).toEqual([1, 2, 3, 4]);
    expect(merged[2]?.payload).toEqual({ text: 'fresh three' });
  });

  it('chooses the next afterSeq from the highest merged record instead of skipping ahead to latestGlobalSeq', () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => seq(index + 1));
    expect(nextStreamAfterSeq({ afterSeq: 0, latestGlobalSeq: 200, records: firstPage })).toBe(100);
    expect(nextStreamAfterSeq({ afterSeq: 150, latestGlobalSeq: 200, records: firstPage })).toBe(
      150,
    );
    expect(nextStreamAfterSeq({ afterSeq: null, latestGlobalSeq: 200, records: [] })).toBe(200);
    expect(nextStreamAfterSeq({ afterSeq: 100, latestGlobalSeq: 100, records: [] })).toBe(100);
  });
});

describe('worker header status and context-shaped usage', () => {
  it('maps context-shaped usage counters so the row never needs a raw fallback', () => {
    expect(
      displayItemOfStreamRecord(
        record('usage', { context: { inputTokens: 12, outputTokens: 3, costUsd: 0.01 } }),
      ),
    ).toMatchObject({ kind: 'usage', inputTokens: 12, outputTokens: 3, costUsd: 0.01 });
    expect(
      displayItemOfStreamRecord(
        record('usage', { usage: { context: { inputTokens: 7, outputTokens: 2 } } }),
      ),
    ).toMatchObject({ kind: 'usage', inputTokens: 7, outputTokens: 2 });
  });

  it('folds lifecycle and error records into one compact header status', () => {
    const lifecycle = (state: string) =>
      displayItemOfStreamRecord(record('lifecycle', { state }));
    expect(streamBadgeStatusOf({ items: [lifecycle('open_requested')] })).toBe('running');
    expect(streamBadgeStatusOf({ items: [lifecycle('turn_ended')] })).toBe('done');
    expect(streamBadgeStatusOf({ items: [lifecycle('dispose_requested')] })).toBe('cancelled');
    // The record `POST /api/oar/sessions/:id/stop` writes when the owner stops a turn.
    expect(
      streamBadgeStatusOf({
        items: [
          lifecycle('open_requested'),
          displayItemOfStreamRecord(
            record('lifecycle', { event: 'turn_aborted', reason: 'owner_abort' }, 2),
          ),
        ],
      }),
    ).toBe('cancelled');
    expect(
      streamBadgeStatusOf({
        items: [lifecycle('open_requested'), displayItemOfStreamRecord(record('error', {}))],
      }),
    ).toBe('failed');
    // Out of quota is a wait for quota or another account, not a failure.
    expect(
      streamBadgeStatusOf({
        items: [lifecycle('open_requested'), displayItemOfStreamRecord(record('error', { code: 'rate_limited' }, 2))],
      }),
    ).toBe('limited');
    expect(streamBadgeStatusOf({ items: [], connection: 'error' })).toBe('failed');
    expect(streamBadgeStatusOf({ items: [], connection: 'loading' })).toBeNull();
  });

  it('keeps the turn outcome when the runner then disposes and the runtime exits', () => {
    const teardown = (outcome: StreamRecord) =>
      streamBadgeStatusOf({
        items: [
          outcome,
          record('lifecycle', { event: 'dispose_requested', control: 'dispose' }, 3),
          record('lifecycle', { event: 'exited', code: 0 }, 4),
        ].map(displayItemOfStreamRecord),
      });
    expect(
      teardown(
        record(
          'error',
          {
            event: 'turn_ended',
            outcome: 'failed',
            failure: 'quota',
            reason: 'Individual quota reached. Resets in 59m53s.',
          },
          2,
        ),
      ),
    ).toBe('limited');
    expect(
      teardown(record('error', { event: 'turn_ended', outcome: 'failed', failure: 'unknown' }, 2)),
    ).toBe('failed');
    expect(
      teardown(record('lifecycle', { event: 'turn_aborted', reason: 'owner_abort' }, 2)),
    ).toBe('cancelled');
    expect(
      teardown(record('lifecycle', { event: 'turn_ended', outcome: 'completed' }, 2)),
    ).toBe('done');
  });

  it('clears a completed badge when a same-epoch warm_idle follow-up resumes execution', () => {
    const turnEnded = (seq: number) =>
      displayItemOfStreamRecord(record('lifecycle', { event: 'turn_ended', outcome: 'completed' }, seq));
    const gitReceipt = (seq: number) =>
      displayItemOfStreamRecord(
        record(
          'tool',
          {
            type: 'git_receipt',
            name: 'git_receipt',
            stage: 'ended',
            result: 'ok',
            output: {
              branch: 'cairn/task-1',
              headSha: 'a'.repeat(40),
              ahead: 0,
              files: [],
              pushed: false,
              reason: 'no_changes',
            },
          },
          seq,
        ),
      );
    const userFollowup = (seq: number) =>
      displayItemOfStreamRecord(record('user', { text: 'Continue please', clientMessageId: 'cm-1' }, seq));
    const inputDelivered = (seq: number, outcome: 'landed' | 'queued' | 'rejected' = 'landed') =>
      displayItemOfStreamRecord(
        record('lifecycle', { event: 'input_delivery', clientMessageId: 'cm-1', outcome }, seq),
      );
    const offlineWaiting = (seq: number) =>
      displayItemOfStreamRecord(
        record('lifecycle', { event: 'followup_waiting_for_runner', clientMessageId: 'cm-1' }, seq),
      );
    const thinking = (seq: number) =>
      displayItemOfStreamRecord(record('thinking', { text: 'Inspecting state' }, seq));
    const subagentThinking = (seq: number) =>
      displayItemOfStreamRecord(
        record('thinking', { text: 'Subagent trailing', agentPath: ['sub-1'] }, seq),
      );

    expect(streamBadgeStatusOf({ items: [turnEnded(1), gitReceipt(2)] })).toBe('done');
    expect(streamBadgeStatusOf({ items: [turnEnded(1), userFollowup(2), offlineWaiting(3)] })).toBe(
      'done',
    );
    expect(streamBadgeStatusOf({ items: [turnEnded(1), subagentThinking(2)] })).toBe('done');
    expect(
      streamBadgeStatusOf({
        items: [turnEnded(1), gitReceipt(2), userFollowup(3), inputDelivered(4, 'landed')],
      }),
    ).toBe('running');
    expect(
      streamBadgeStatusOf({
        items: [turnEnded(1), userFollowup(2), inputDelivered(3, 'queued')],
      }),
    ).toBe('running');
    expect(
      streamBadgeStatusOf({
        items: [turnEnded(1), userFollowup(2), inputDelivered(3, 'rejected')],
      }),
    ).toBe('done');
    expect(
      streamBadgeStatusOf({
        items: [turnEnded(1), userFollowup(2), thinking(3)],
      }),
    ).toBe('running');
    expect(
      streamBadgeStatusOf({
        items: [turnEnded(1), userFollowup(2), inputDelivered(3), thinking(4), turnEnded(5)],
      }),
    ).toBe('done');
    expect(
      streamBadgeStatusOf({
        items: [
          displayItemOfStreamRecord(record('error', { code: 'rate_limited' }, 1)),
          thinking(2),
        ],
      }),
    ).toBe('limited');
  });
});

describe('displayItemOfStreamRecord OAR observe parity', () => {
  it('extracts Claude AskUserQuestion and Codex requestUserInput via OAR userQuestionOf', () => {
    const claudeItem = displayItemOfStreamRecord(
      record(
        'question',
        {
          type: 'can_use_tool',
          body: {
            request: {
              tool_name: 'AskUserQuestion',
              input: {
                questions: [
                  {
                    header: 'Deploy',
                    question: 'Ship to staging?',
                    multiSelect: false,
                    options: [{ label: 'Yes', description: 'Deploy now' }, { label: 'No' }],
                  },
                ],
              },
            },
          },
        },
        50,
      ),
    );
    expect(claudeItem.kind).toBe('question');
    if (claudeItem.kind === 'question') {
      expect(claudeItem.questions).toHaveLength(1);
      expect(claudeItem.questions[0]?.question).toBe('Ship to staging?');
      expect(claudeItem.questions[0]?.options.map((o) => o.label)).toEqual(['Yes', 'No']);
    }
  });
});

describe('worker status chip comes from the server, records only refine it', () => {
  const thinking = displayItemOfStreamRecord(record('thinking', { text: 'mid turn' }, 5));
  const tool = displayItemOfStreamRecord(record('tool', { name: 'bash', input: {} }, 6));
  const midTurn = [thinking, tool];

  it('reads no outcome from records that carry none', () => {
    expect(streamBadgeStatusOf({ items: midTurn })).toBeNull();
  });

  it('a disposed session never reads running, even cut off mid-turn', () => {
    const raw = streamBadgeStatusOf({ items: midTurn });
    expect(workerChipStatusOf(raw, 'done', 'disposed')).toBe('done');
    expect(workerChipStatusOf('running', 'done', 'disposed')).toBe('done');
    expect(workerChipStatusOf('running', 'building', 'disposed')).not.toBe('running');
    expect(workerChipStatusOf('running', 'waiting_merge', 'disposed')).toBe('waiting_merge');
    expect(workerChipStatusOf('running', 'building', 'completed')).toBe('done');
    expect(workerChipStatusOf('running', 'building', 'failed')).toBe('failed');
    expect(workerChipStatusOf('running', 'building', 'interrupted')).toBe('cancelled');
  });

  it('a done todo whose outcome record is outside the loaded page shows its real state', () => {
    expect(workerChipStatusOf(null, 'done', 'completed')).toBe('done');
    expect(workerChipStatusOf(null, 'done', null)).toBe('done');
    expect(workerChipStatusOf(null, 'failed', 'failed')).toBe('failed');
    expect(workerChipStatusOf(null, 'stopped', 'disposed')).toBe('cancelled');
  });

  it('while the session is active the records refine the chip', () => {
    expect(workerChipStatusOf('limited', 'building', 'active')).toBe('limited');
    expect(workerChipStatusOf('failed', 'building', 'active')).toBe('failed');
    expect(workerChipStatusOf(null, 'building', 'active')).toBe('running');
    expect(workerChipStatusOf(null, 'done', 'active')).toBe('running');
    expect(workerChipStatusOf('done', 'done', 'active')).toBe('done');
  });
});
