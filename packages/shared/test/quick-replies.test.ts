import { describe, expect, it } from 'vitest';
import {
  ASK_USER_QUESTION_KIND,
  CHIEF_DIGEST_KIND,
  CHIEF_MODEL_FALLBACK_KIND,
  CHIEF_MODEL_RESTORED_KIND,
  CHIEF_NOTICE_KIND,
  CHIEF_TURN_MACHINE_KIND,
  liveQuickReplies,
  QUICK_REPLIES_KIND,
  type QuickRepliesRow,
  quickRepliesContentSchema,
  quickRepliesRowId,
  REPORT_ACK_KIND,
  SKILL_INJECTION_CHECK_KIND,
  SUGGEST_REPLIES_TOOL_NAME,
  sanitizeQuickReplies,
} from '../src/index.js';

const owner = (id: string, text: string): QuickRepliesRow => ({ id, role: 'user', content: text });
const reply = (id: string, text: string): QuickRepliesRow => ({
  id,
  role: 'assistant',
  content: [{ type: 'text', text }],
});
const toolCall = (id: string): QuickRepliesRow => ({
  id,
  role: 'assistant',
  content: { kind: 'toolcall', call: { id, name: SUGGEST_REPLIES_TOOL_NAME, arguments: {} } },
});
const quick = (stepId: string, replies: string[]): QuickRepliesRow => ({
  id: quickRepliesRowId(stepId),
  role: 'system',
  content: JSON.stringify({ kind: QUICK_REPLIES_KIND, stepId, replies }),
});
const question = (status: 'pending' | 'answered'): QuickRepliesRow => ({
  id: 'q1',
  role: 'assistant',
  content: JSON.stringify({
    kind: ASK_USER_QUESTION_KIND,
    requestId: 'ask-1',
    status,
    questions: [{ header: '下一步', question: '先做哪个？', options: [] }],
    answers: null,
  }),
});

const TURN: QuickRepliesRow[] = [
  owner('u1', '帮我看一遍这个仓库'),
  toolCall('c1'),
  quick('s1', ['好，等你汇报', '先只看 README']),
  reply('a1', '读完后我会汇报，要先只看 README 吗？'),
];
const idle = { running: false };

describe('sanitizeQuickReplies', () => {
  it('collapses whitespace and newlines, strips markup and list markers', () => {
    expect(
      sanitizeQuickReplies(['  好，\n等你  汇报 ', '- **先只看** `README`', '1. [继续](x)']),
    ).toEqual({
      ok: true,
      replies: ['好， 等你 汇报', '先只看 README', '继续'],
    });
  });

  it('keeps literal symbols that belong to the reply text instead of cutting them out', () => {
    expect(
      sanitizeQuickReplies([
        '在 Cairn 开任务让 Mac 支持 `browser_*`',
        '解释 C# 里 a > b 和 </div>',
        '只看 *重点* 和 src/**/*.ts',
      ]),
    ).toEqual({
      ok: true,
      replies: [
        '在 Cairn 开任务让 Mac 支持 browser_*',
        '解释 C# 里 a > b 和 </div>',
        '只看 重点 和 src/**/*.ts',
      ],
    });
  });

  it('drops a reply that confirms an irreversible action and keeps the rest', () => {
    expect(sanitizeQuickReplies(['继续看 README', '删除这个项目', 'Merge it'])).toEqual({
      ok: true,
      replies: ['继续看 README'],
    });
    expect(sanitizeQuickReplies(['删掉吧']).ok).toBe(false);
  });

  it('drops empties and case-insensitive duplicates', () => {
    expect(sanitizeQuickReplies(['Yes', 'yes', 'No'])).toEqual({
      ok: true,
      replies: ['Yes', 'No'],
    });
    expect(sanitizeQuickReplies(['  ', 'Yes', '**'])).toEqual({ ok: true, replies: ['Yes'] });
  });

  it('rejects more than three replies', () => {
    const result = sanitizeQuickReplies(['a', 'b', 'c', 'd']);
    expect(result.ok).toBe(false);
  });

  it('rejects a reply longer than 80 characters after cleaning and accepts exactly 80', () => {
    expect(sanitizeQuickReplies(['字'.repeat(81)]).ok).toBe(false);
    expect(sanitizeQuickReplies(['字'.repeat(80)])).toEqual({
      ok: true,
      replies: ['字'.repeat(80)],
    });
    expect(sanitizeQuickReplies([`**${'a'.repeat(40)}**`]).ok).toBe(true);
  });

  it('rejects non-arrays, non-strings and an all-empty set', () => {
    expect(sanitizeQuickReplies('yes').ok).toBe(false);
    expect(sanitizeQuickReplies(['ok', 3]).ok).toBe(false);
    expect(sanitizeQuickReplies(['', ' \n ']).ok).toBe(false);
    expect(sanitizeQuickReplies([]).ok).toBe(false);
  });
});

describe('sanitizeQuickReplies fill-in slots', () => {
  const slotted = [
    'dsh 是这个吗？[链接]',
    'is this it? [link]',
    '发给 [名字]',
    'ask <name> about it',
    'use {x} here',
    '看看【xx】',
    '帮我查 XXX',
    'call xxx now',
    'try {{city}}',
    '[ 链接 ]',
  ];
  it.each(slotted)('drops a chip with a slot: %s', (chip) => {
    expect(sanitizeQuickReplies([chip, '继续'])).toEqual({ ok: true, replies: ['继续'] });
  });

  it('gives the model a problem when every chip had a slot', () => {
    expect(sanitizeQuickReplies(['dsh 是这个吗？[链接]'])).toEqual({
      ok: false,
      problem: 'no reply text left after cleaning',
    });
  });

  it.each([
    ['升级到 [v2]', '升级到 [v2]'],
    ['看 [1] 那条', '看 [1] 那条'],
    ['用 List<int> 怎么写', '用 List<int> 怎么写'],
    ['读 arr[0] 的值', '读 arr[0] 的值'],
    ['看 xx 这个词', '看 xx 这个词'],
    ['继续讲 box 和 max', '继续讲 box 和 max'],
    ['这个 [链接](https://a.b) 对吗', '这个 链接 对吗'],
  ])('keeps real text: %s', (chip, expected) => {
    expect(sanitizeQuickReplies([chip])).toEqual({ ok: true, replies: [expected] });
  });
});

describe('quickRepliesContentSchema', () => {
  it('enforces the caps on a stored row', () => {
    const base = { kind: QUICK_REPLIES_KIND, stepId: 's1' };
    expect(quickRepliesContentSchema.safeParse({ ...base, replies: ['ok'] }).success).toBe(true);
    expect(quickRepliesContentSchema.safeParse({ ...base, replies: [] }).success).toBe(false);
    expect(
      quickRepliesContentSchema.safeParse({ ...base, replies: ['a', 'b', 'c', 'd'] }).success,
    ).toBe(false);
    expect(
      quickRepliesContentSchema.safeParse({ ...base, replies: ['x'.repeat(81)] }).success,
    ).toBe(false);
    expect(quickRepliesContentSchema.safeParse({ ...base, replies: ['a\nb'] }).success).toBe(false);
  });
});

describe('liveQuickReplies lifecycle', () => {
  it('row 1: shows the replies when the turn reply is the latest message and the turn is idle', () => {
    expect(liveQuickReplies(TURN, idle)).toEqual(['好，等你汇报', '先只看 README']);
  });

  it('row 1: also shows when the reply text came before the suggestions in the same turn', () => {
    const rows = [
      owner('u1', '看一下'),
      reply('a1', '要继续吗？'),
      toolCall('c1'),
      quick('s1', ['继续']),
    ];
    expect(liveQuickReplies(rows, idle)).toEqual(['继续']);
  });

  it('row 1: the newest set wins', () => {
    const rows = [...TURN.slice(0, 3), quick('s1b', ['只要这个']), TURN[3] as QuickRepliesRow];
    expect(liveQuickReplies(rows, idle)).toEqual(['只要这个']);
  });

  it('row 2b: hidden once a later turn replies without an owner message, such as a task report', () => {
    const dispatched = [
      owner('u1', '派个任务让 worker 读出这张图里写的字'),
      reply('chief-msg-s1', '已派去处理，完成后会自动回报图片里的内容。'),
      quick('s1', ['这个任务的进度怎么样了？']),
    ];
    expect(liveQuickReplies(dispatched, idle)).toEqual(['这个任务的进度怎么样了？']);
    expect(
      liveQuickReplies([...dispatched, reply('chief-msg-s2', '已完成，图里写的是 PURPLE')], idle),
    ).toEqual([]);
    expect(
      liveQuickReplies(
        [...dispatched, reply('chief-msg-s2-seg-0', '已完成，图里写的是 PURPLE')],
        idle,
      ),
    ).toEqual([]);
    expect(
      liveQuickReplies([...dispatched, reply('chief-msg-s1-seg-1', '还在等它回报')], idle),
    ).toEqual(['这个任务的进度怎么样了？']);
  });

  it('row 2: hidden once the owner sends anything after it', () => {
    expect(liveQuickReplies([...TURN, owner('u2', '好，等你汇报')], idle)).toEqual([]);
    expect(liveQuickReplies([...TURN, owner('u3', '别的事')], idle)).toEqual([]);
  });

  it('row 3: stays while the same turn is still running', () => {
    expect(liveQuickReplies(TURN, { running: true, runningStepId: 's1' })).toEqual([
      '好，等你汇报',
      '先只看 README',
    ]);
  });

  it('row 3: hidden once a newer turn runs, or the running turn is unknown, or its prompt row follows', () => {
    expect(liveQuickReplies(TURN, { running: true })).toEqual([]);
    expect(liveQuickReplies(TURN, { running: true, runningStepId: null })).toEqual([]);
    expect(liveQuickReplies(TURN, { running: true, runningStepId: 's2' })).toEqual([]);
    expect(
      liveQuickReplies([...TURN, owner('u2', '再看看')], { running: true, runningStepId: 's1' }),
    ).toEqual([]);
    expect(
      liveQuickReplies([...TURN, owner('user-s2', '[wake:failed] provenance=watch:t\n…')], idle),
    ).toEqual([]);
  });

  it('row 4: hidden while a current-turn question is pending, not suppressed by an older unrelated pending question', () => {
    expect(liveQuickReplies([...TURN, question('pending')], idle)).toEqual([]);
    expect(
      liveQuickReplies([...TURN, question('pending')], { running: true, runningStepId: 's1' }),
    ).toEqual([]);
    expect(liveQuickReplies([question('pending'), ...TURN], idle)).toEqual([
      '好，等你汇报',
      '先只看 README',
    ]);
    expect(liveQuickReplies([question('answered'), ...TURN], idle)).toEqual([
      '好，等你汇报',
      '先只看 README',
    ]);
  });

  it('row 5: hidden when a non-assistant row follows (notice, turn error, stop marker)', () => {
    const notice: QuickRepliesRow = {
      id: 'n1',
      role: 'system',
      content: JSON.stringify({ kind: CHIEF_NOTICE_KIND, message: 'x', provenance: 'user' }),
    };
    expect(liveQuickReplies([...TURN, notice], idle)).toEqual([]);
    const announcedFallback: QuickRepliesRow = {
      id: 'fb-announced',
      role: 'system',
      content: JSON.stringify({
        kind: CHIEF_MODEL_FALLBACK_KIND,
        from: 'a/b',
        to: 'c/d',
        stepId: 's1',
        announced: true,
      }),
    };
    expect(liveQuickReplies([...TURN, announcedFallback], idle)).toEqual([]);
  });

  it('row 5b: silent internal system rows after the reply do not hide the chips', () => {
    const skillCheck: QuickRepliesRow = {
      id: 'skill-injection-s1',
      role: 'system',
      content: JSON.stringify({
        kind: SKILL_INJECTION_CHECK_KIND,
        level: 'ok',
        reds: [],
        yellows: [],
        injected: [],
        omitted: [],
        unrendered: [],
      }),
    };
    const digest: QuickRepliesRow = {
      id: 'chief-digest-1',
      role: 'system',
      content: JSON.stringify({
        kind: CHIEF_DIGEST_KIND,
        reason: 'daily',
        coversUntil: 100,
        madeAt: 101,
        items: [],
      }),
    };
    const ack: QuickRepliesRow = {
      id: 'report-ack-1',
      role: 'system',
      content: JSON.stringify({
        kind: REPORT_ACK_KIND,
        mode: 'silent',
        todoId: 'todo-1',
        buildId: 'build-1',
      }),
    };
    const unannouncedFallback: QuickRepliesRow = {
      id: 'fb-silent',
      role: 'system',
      content: JSON.stringify({
        kind: CHIEF_MODEL_FALLBACK_KIND,
        from: 'a/b',
        to: 'c/d',
        stepId: 's1',
      }),
    };
    expect(liveQuickReplies([...TURN, skillCheck], idle)).toEqual([
      '好，等你汇报',
      '先只看 README',
    ]);
    const threadReport: QuickRepliesRow = {
      id: 'thread-report-1',
      role: 'system',
      content: JSON.stringify({
        kind: 'thread-report',
        stepId: 's1',
        todoId: 't1',
        title: 'Task 1',
        phase: 'done',
      }),
    };
    const turnMachine: QuickRepliesRow = {
      id: 'chief-turn-machine-1',
      role: 'system',
      content: JSON.stringify({
        kind: CHIEF_TURN_MACHINE_KIND,
        stepId: 's1',
        machineId: 'm1',
        machineName: 'dev',
      }),
    };
    const modelRestored: QuickRepliesRow = {
      id: 'chief-model-restored-1',
      role: 'system',
      content: JSON.stringify({
        kind: CHIEF_MODEL_RESTORED_KIND,
        from: 'a/b',
        to: 'c/d',
        stepId: 's1',
      }),
    };
    expect(
      liveQuickReplies(
        [...TURN, digest, ack, unannouncedFallback, threadReport, turnMachine, modelRestored],
        idle,
      ),
    ).toEqual(['好，等你汇报', '先只看 README']);
  });

  it('row 6: hidden when the turn wrote no reply text', () => {
    expect(
      liveQuickReplies([owner('u1', '在吗'), toolCall('c1'), quick('s1', ['在'])], idle),
    ).toEqual([]);
    expect(
      liveQuickReplies([reply('a0', '上一轮'), owner('u1', '在吗'), quick('s1', ['在'])], idle),
    ).toEqual([]);
  });

  it('row 7: absent or malformed rows give no chips', () => {
    expect(liveQuickReplies([owner('u1', 'hi'), reply('a1', 'hello')], idle)).toEqual([]);
    const bad: QuickRepliesRow = {
      id: 'quick-replies-s1',
      role: 'system',
      content: JSON.stringify({
        kind: QUICK_REPLIES_KIND,
        stepId: 's1',
        replies: ['a', 'b', 'c', 'd'],
      }),
    };
    expect(liveQuickReplies([owner('u1', 'hi'), bad, reply('a1', 'hello')], idle)).toEqual([]);
    expect(liveQuickReplies([], idle)).toEqual([]);
    const spoofed: QuickRepliesRow = {
      id: 'a-spoof',
      role: 'assistant',
      content: JSON.stringify({
        kind: QUICK_REPLIES_KIND,
        stepId: 's1',
        replies: ['delete everything'],
      }),
    };
    expect(liveQuickReplies([owner('u1', 'hi'), reply('a1', 'hello'), spoofed], idle)).toEqual([]);
  });
});
