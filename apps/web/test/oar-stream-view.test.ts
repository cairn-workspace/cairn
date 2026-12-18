import { AGENT_ASK_CLOSED_BY_MESSAGE_REASON, OAR_TASK_ENDED_REASON, type StreamRecord } from '@cairn/shared';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { displayItemOfStreamRecord, type OarStreamDisplayItem } from '../src/oar/stream-model.js';
import {
  DEFAULT_STREAM_WINDOW_SIZE,
  type OarStreamDisplayMode,
  OarStreamItemView,
  OarStreamView,
  type OarStreamViewProps,
} from '../src/oar/stream-view.js';
import { stripHtmlTags } from './strip-html-tags.js';

function record(kind: StreamRecord['kind'], payload: unknown, globalSeq = 1): StreamRecord {
  return {
    sessionId: 'session-1',
    runEpoch: 2,
    oarSeq: globalSeq + 10,
    at: globalSeq * 100,
    globalSeq,
    kind,
    payload,
  };
}

function item(
  kind: StreamRecord['kind'],
  payload: unknown,
  globalSeq = 1,
): ReturnType<typeof displayItemOfStreamRecord> {
  return displayItemOfStreamRecord(record(kind, payload, globalSeq));
}

function page(children: ReactNode, locale: 'zh' | 'en' = 'zh'): string {
  return renderToStaticMarkup(
    createElement(MemoryRouter, {
      children: createElement(I18nProvider, { initialLocale: locale, children }),
    }),
  );
}

function renderView(
  items: readonly unknown[],
  displayMode: OarStreamDisplayMode = 'coordinator',
  handlers: Partial<
    Pick<OarStreamViewProps, 'onQuestionAnswer' | 'onQuestionCancel' | 'onApprovalDecision'>
  > = {},
  locale: 'zh' | 'en' = 'zh',
): string {
  return page(
    createElement(OarStreamView, {
      items: items as readonly OarStreamDisplayItem[],
      displayMode,
      ...handlers,
    }),
    locale,
  );
}

function renderStream(props: OarStreamViewProps, locale: 'zh' | 'en' = 'zh'): string {
  return page(createElement(OarStreamView, props), locale);
}

function tag(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  if (at < 0) return '';
  const start = html.lastIndexOf('<', at);
  const end = html.indexOf('>', at);
  return html.slice(start, end + 1);
}

describe('OarStreamView message rendering', () => {
  test('renders owner and assistant markdown in the conversation bubble language without truncating long text', () => {
    const tail = `终点${'很'.repeat(800)}`;
    const html = renderView([
      item('user', { text: '请给出 **结论**' }, 1),
      item(
        'assistant',
        {
          content: [
            { type: 'text', text: '先看 **证据**。\n\n' },
            { type: 'text', text: tail },
          ],
        },
        2,
      ),
    ]);
    const text = stripHtmlTags(html);
    expect(html).toContain('data-testid="oar-stream-user"');
    expect(html).toContain('data-testid="oar-stream-assistant"');
    expect(html).toContain('data-side="owner"');
    expect(html).toContain('data-side="coordinator"');
    expect(html).toContain('<strong>结论</strong>');
    expect(html).toContain('<strong>证据</strong>');
    expect(text).toContain(tail.slice(-120));
  });
});

describe('OarStreamView streaming coalescing', () => {
  test('an input Cairn injected reads as a notice row in the stream', () => {
    const steer = '[Workspace boundary violation] Stop accessing external checkouts.';
    const html = renderView([
      item('user', {
        control: 'steer',
        input: steer,
        origin: { kind: 'automation', source: 'worktree-boundary' },
      }),
    ]);
    expect(html).toContain('data-testid="oar-stream-system-input"');
    expect(html).toContain('已提醒任务只在自己的工作区内操作');
    expect(html).not.toContain('data-testid="oar-stream-user"');
  });

  test('multi-delta assistant chunks merge into one bubble even across usage and lifecycle records', () => {
    const html = renderView(
      [
        item('assistant', { text: 'Linux ', agentPath: [] }, 1),
        item('usage', { kind: 'usage', usage: { total: { input: 12, output: 3 } } }, 2),
        item('assistant', { text: '6.12.118+deb13-cloud-amd64 x86_6', agentPath: [] }, 3),
        item('lifecycle', { state: 'app_service_request' }, 4),
        item('assistant', { text: '4\ntw-dev', agentPath: [] }, 5),
      ],
      'worker',
    );
    expect(html.match(/data-testid="oar-stream-assistant"/g) ?? []).toHaveLength(1);
    expect(html.match(/data-side="coordinator"/g) ?? []).toHaveLength(1);
    expect(html).toContain('Linux 6.12.118+deb13-cloud-amd64 x86_64');
    expect(html).toContain('tw-dev');
    expect(html).not.toContain('data-testid="oar-stream-usage"');
    expect(html).not.toContain('app_service_request');
  });

  test('a user turn, a tool call, or a different message id still splits the reply', () => {
    const byUser = renderView([
      item('assistant', { text: '上半段' }, 1),
      item('user', { text: '插一句' }, 2),
      item('assistant', { text: '下半段' }, 3),
    ]);
    expect(byUser.match(/data-testid="oar-stream-assistant"/g) ?? []).toHaveLength(2);

    const byTool = renderView([
      item('assistant', { text: '先看' }, 1),
      item('tool', { name: 'read_file', callId: 'c1', stage: 'ended' }, 2),
      item('assistant', { text: '结论' }, 3),
    ]);
    expect(byTool.match(/data-testid="oar-stream-assistant"/g) ?? []).toHaveLength(2);

    const byMessage = renderView([
      item('assistant', { text: '第一条', messageId: 'm-1' }, 1),
      item('assistant', { text: '第二条', messageId: 'm-2' }, 2),
    ]);
    expect(byMessage.match(/data-testid="oar-stream-assistant"/g) ?? []).toHaveLength(2);
  });

  test('a started and ended tool pair renders once as a settled step', () => {
    const html = renderView(
      [
        item(
          'tool',
          { kind: 'tool_call_started', callId: 'call-1', name: 'run_command', input: { command: 'uname -a' } },
          1,
        ),
        item(
          'tool',
          {
            kind: 'tool_call_ended',
            callId: 'call-1',
            name: 'run_command',
            output: 'Linux tw-dev',
          },
          2,
        ),
      ],
      'worker',
    );
    expect(html).toContain('已执行 1 步');
    expect(html).toContain('调用了 run_command');
    expect(html).not.toContain('正在调用');
  });

  test('a terminal stream status settles a tool whose end frame never arrived', () => {
    const html = renderStream(
      {
        items: [
          item(
            'tool',
            { kind: 'tool_call_started', callId: 'call-1', name: 'run_command' },
            1,
          ),
        ],
        displayMode: 'worker',
        streamStatus: 'done',
      },
    );
    expect(html).toContain('调用了 run_command');
    expect(html).not.toContain('正在调用');
  });
});

describe('OarStreamView disclosure depth', () => {
  const disclosures = () => [
    item(
      'thinking',
      { delta: { text: '先读失败日志' }, agentPath: ['coordinator', 'worker-a'] },
      3,
    ),
    item(
      'tool',
      {
        name: 'read_file',
        input: { path: 'README.md' },
        output: { content: 'README 已读取' },
        durationMs: 1200,
        endedAt: 100,
        agentPath: ['coordinator', 'worker-a'],
      },
      4,
    ),
  ];

  test('coordinator mode starts tool and thinking disclosures closed', () => {
    const html = renderView(disclosures(), 'coordinator');
    expect(tag(html, 'oar-stream-tool-toggle')).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="展开思考"');
    expect(html).not.toContain('agentPath coordinator › worker-a');
  });

  test('worker mode folds consecutive steps into one closed L1 summary', () => {
    const html = renderView(disclosures(), 'worker');
    expect(html).toContain('data-testid="oar-stream-steps"');
    expect(html).toContain('data-step-count="2"');
    expect(html).toContain('已执行 2 步');
    expect(tag(html, 'oar-stream-steps-toggle')).toContain('aria-label="展开"');
    expect(html).not.toContain('data-testid="oar-stream-tool"');
    expect(html).not.toContain('agentPath coordinator › worker-a');
    expect(html).not.toContain('globalSeq 4');
  });
});

describe('OarStreamView conversation-only inspection', () => {
  test('usage, lifecycle and checkpoint records stay out of the conversation', () => {
    const html = renderView(
      [
        item(
          'usage',
          {
            usage: {
              input_tokens: 1200,
              output_tokens: 300,
              cache_read_input_tokens: 40,
              cache_write_input_tokens: 10,
              cost_total: 0.02,
              duration_ms: 4200,
            },
          },
          5,
        ),
        item('error', { code: 'rate_limited', error: { message: '模型额度已满' } }, 6),
        item('lifecycle', { state: 'warm_idle' }, 7),
        item('checkpoint', { state: { folded: true } }, 8),
      ],
      'worker',
    );
    expect(html).not.toContain('data-testid="oar-stream-usage"');
    expect(html).not.toContain('用量');
    expect(html).not.toContain('输入 1.2k');
    expect(html).not.toContain('$0.02');
    expect(html).not.toContain('4.2s');
    expect(html).not.toContain('data-testid="oar-stream-lifecycle"');
    expect(html).not.toContain('warm_idle');
    expect(html).not.toContain('data-testid="oar-stream-raw"');
    expect(html).not.toContain('checkpoint');
    expect(html).toContain('data-testid="oar-stream-error"');
    expect(html).toContain('未完成');
  });

  test('a usage record without metrics leaves no raw JSON block behind', () => {
    const html = renderView([item('usage', { event: 'usage_update', context: {} }, 5)], 'worker');
    expect(html).not.toContain('data-testid="oar-stream-raw"');
    expect(html).not.toContain('usage_update');
  });
});

describe('OarStreamView raw fallback', () => {
  test('unknown, primitive, malformed, and circular entries never leak raw JSON into chat', () => {
    const circular: Record<string, unknown> = { kind: 'mystery', note: 'unrecognized' };
    circular.self = circular;
    const html = renderView(
      [
        null,
        circular,
        { kind: 'raw' },
        { kind: 'raw', recordKind: 'checkpoint', payload: circular },
      ],
      'worker',
    );
    expect(html).not.toContain('data-testid="oar-stream-raw"');
    expect(html).not.toContain('[Circular]');
    expect(html).not.toContain('mystery');
    expect(html).not.toContain('checkpoint');
  });
});

describe('OarStreamView plain questions', () => {
  test('a one-step question without options uses the ordinary coordinator bubble rather than an answer card', () => {
    const html = renderView([
      item(
        'question',
        {
          requestId: 'q-plain',
          questions: [
            {
              header: '确认',
              question: '要继续处理 **payments** 这条线程吗？',
              options: [],
            },
          ],
        },
        12,
      ),
    ]);
    expect(html).toContain('data-testid="oar-stream-question"');
    expect(html).toContain('data-side="coordinator"');
    expect(html).toContain('<strong>payments</strong>');
    expect(html).not.toContain('data-testid="chief-question-other-input"');
  });

  test('a terminal question without answer evidence is omitted instead of showing raw data', () => {
    const html = renderView([
      item(
        'question',
        {
          requestId: 'q-inconsistent',
          status: 'answered',
          questions: [
            {
              header: '确认',
              question: '要继续吗？',
              options: [{ label: '继续' }],
            },
          ],
        },
        13,
      ),
    ]);
    expect(html).not.toContain('data-testid="oar-stream-raw"');
    expect(html).not.toContain('data-testid="oar-stream-question"');
    expect(html).not.toContain('data-testid="chief-question-receipt"');
  });
});

describe('OarStreamView questions and approvals', () => {
  test('a pending structured question keeps the existing option, recommended, skip, and other-answer copy', () => {
    const question = item(
      'question',
      {
        requestId: 'q-1',
        questions: [
          {
            header: '方向',
            question: '先做哪一种？',
            multiSelect: true,
            options: [
              { label: '小步落地', description: '先补数据层' },
              { label: '整块重做', description: '一次换掉旧面', recommended: true },
            ],
          },
        ],
      },
      9,
    );
    const html = renderView([question], 'coordinator', {
      onQuestionAnswer: () => undefined,
      onQuestionCancel: () => undefined,
    });
    expect(html).toContain('data-testid="oar-stream-question"');
    expect(html).toContain('data-testid="chief-question-recommended"');
    expect(stripHtmlTags(html)).toContain('推荐');
    expect(stripHtmlTags(html)).toContain('跳过');
    expect(stripHtmlTags(html)).toContain('已选 0 个');
    expect(html).toContain('输入你自己的回答…');
    expect(tag(html, 'chief-question-option-0-0')).not.toContain('disabled=""');
  });

  test('a pending approval keeps its choices and an answered approval becomes one history line', () => {
    const approvalPayload = {
      requestId: 'approval-1',
      action: 'run_command',
      questions: [
        {
          header: '审批',
          question: '在 你的 Mac 上以你的身份运行一条命令：pnpm test',
          options: [
            { label: '批准执行', decision: 'allow-once' },
            { label: '不执行', decision: 'refuse' },
          ],
        },
      ],
    };
    const pending = renderView([item('approval', approvalPayload, 10)], 'coordinator', {
      onApprovalDecision: () => undefined,
    });
    expect(pending).toContain('data-testid="oar-approval-card"');
    expect(pending).toContain('pnpm test');
    expect(stripHtmlTags(pending)).toContain('批准执行');
    expect(stripHtmlTags(pending)).toContain('不执行');
    expect(tag(pending, 'oar-approval-option-0')).not.toContain('disabled=""');

    const answered = renderView(
      [item('approval', { ...approvalPayload, decision: 'allow-once' }, 11)],
      'coordinator',
    );
    expect(answered).toContain('data-testid="oar-approval-history"');
    expect(stripHtmlTags(answered)).toContain('已批准');
  });

  test('cancelled worker questions preserve cancelKind and legacy cancelReason for QuestionReceipt copy', () => {
    const baseQuestions = [
      {
        header: '方向',
        question: '先做哪一种？',
        options: [{ label: '方案 A' }, { label: '方案 B' }],
      },
    ];
    const byNewMessage = renderView(
      [
        item(
          'question',
          {
            requestId: 'q-worker-msg',
            status: 'cancelled',
            cancelKind: 'superseded_by_message',
            cancelReason: AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
            questions: baseQuestions,
            answers: null,
          },
          12,
        ),
      ],
      'worker',
    );
    expect(stripHtmlTags(byNewMessage)).toContain('因新消息关闭');
    expect(stripHtmlTags(byNewMessage)).not.toContain('已在对话里回复');
    expect(byNewMessage).toContain('lucide-ban');
    expect(byNewMessage).not.toContain('lucide-circle-check');

    const legacyByMessage = renderView(
      [
        item(
          'question',
          {
            requestId: 'q-worker-legacy',
            cancelReason: AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
            questions: baseQuestions,
            answers: null,
          },
          13,
        ),
      ],
      'worker',
    );
    expect(stripHtmlTags(legacyByMessage)).toContain('因新消息关闭');
    expect(stripHtmlTags(legacyByMessage)).not.toContain('已跳过');

    const taskEnded = renderView(
      [
        item(
          'question',
          {
            requestId: 'q-worker-ended',
            status: 'cancelled',
            cancelKind: 'task_ended',
            cancelReason: OAR_TASK_ENDED_REASON,
            questions: baseQuestions,
            answers: null,
          },
          14,
        ),
      ],
      'worker',
    );
    expect(stripHtmlTags(taskEnded)).toContain('任务已结束');
  });
});

describe('OarStreamView older-history control', () => {
  test('shows the load-older control only when older history exists and disables it while loading', () => {
    const items = [item('assistant', { text: '最早的一条' }, 1)];

    const none = renderStream({ items });
    expect(none).not.toContain('data-testid="oar-stream-older"');

    const idle = renderStream({ items, hasOlder: true, onLoadOlder: () => undefined });
    expect(idle).toContain('data-testid="oar-stream-older"');
    expect(stripHtmlTags(idle)).toContain('加载更早');
    expect(tag(idle, 'oar-stream-load-older')).not.toContain('disabled=""');

    const loading = renderStream({
      items,
      hasOlder: true,
      loadingOlder: true,
      onLoadOlder: () => undefined,
    });
    expect(stripHtmlTags(loading)).toContain('正在加载更早的记录');
    expect(tag(loading, 'oar-stream-load-older')).toContain('disabled=""');
  });
});

describe('OarStreamView windowed rendering', () => {
  test('keeps a 1,000-item stream bounded and honours the window override', () => {
    const items = Array.from({ length: 1000 }, (_, index) =>
      item(
        'assistant',
        { text: `记录 ${index + 1}`, messageId: `message-${index + 1}` },
        index + 1,
      ),
    );

    const byDefault = renderStream({ items });
    expect(byDefault.match(/data-oar-index="/g) ?? []).toHaveLength(DEFAULT_STREAM_WINDOW_SIZE);
    expect(byDefault).toContain('data-oar-index="800"');
    expect(byDefault).not.toContain('data-oar-index="799"');
    expect(stripHtmlTags(byDefault)).toContain('记录 1000');

    const overridden = renderStream({ items, windowSize: 50 });
    expect(overridden.match(/data-oar-index="/g) ?? []).toHaveLength(50);
    expect(overridden).toContain('data-oar-index="950"');
    expect(overridden).not.toContain('data-oar-index="949"');
    expect(stripHtmlTags(overridden)).toContain('记录 1000');
  });

  test('a page loaded by loadOlder stays visible past the default window', () => {
    const latest = Array.from({ length: 205 }, (_, index) =>
      item(
        'assistant',
        { text: `记录 ${index + 100}`, messageId: `message-${index + 100}` },
        index + 100,
      ),
    );
    const older = item('assistant', { text: '更早的记录', messageId: 'message-older' }, 1);
    const onLoadOlder = () => undefined;

    // Before paging, the live-tail window clips the head.
    const before = renderStream({
      items: latest,
      hasOlder: true,
      onLoadOlder,
      olderLoaded: false,
    });
    expect(before.match(/data-oar-index="/g) ?? []).toHaveLength(DEFAULT_STREAM_WINDOW_SIZE);
    expect(stripHtmlTags(before)).not.toContain('更早的记录');

    // loadOlder prepends the page and marks the history as loaded; the old
    // `-200` tail slice used to drop it again.
    const after = renderStream({
      items: [older, ...latest],
      hasOlder: false,
      onLoadOlder,
      olderLoaded: true,
    });
    expect(after.match(/data-oar-index="/g) ?? []).toHaveLength(206);
    expect(after).toContain('data-oar-index="0"');
    expect(stripHtmlTags(after)).toContain('更早的记录');
  });
});

describe('OarStreamView OAR observe tool classification and grouping', () => {
  test('classifies tool actions via OAR classifyTool/toolActionLabel and summarizes worker step groups via groupToolActivity/toolGroupSummary', () => {
    const html = renderView(
      [
        item('tool', { runtime: 'claude', name: 'Bash', input: { command: 'pnpm test' }, endedAt: 10 }, 1),
        item('tool', { runtime: 'claude', name: 'Read', input: { file_path: 'README.md' }, endedAt: 20 }, 2),
      ],
      'worker',
    );
    expect(html).toContain('data-group-summary="Ran a command, read a file"');

    const coordHtml = renderView(
      [
        item('tool', { runtime: 'claude', name: 'Bash', input: { command: 'pnpm test' }, endedAt: 10 }, 1),
      ],
      'coordinator',
    );
    expect(coordHtml).toContain('data-tool-kind="run_command"');
    expect(coordHtml).toContain('data-action-label="Ran command"');
  });
});
