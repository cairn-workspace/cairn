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

  it('preserves reversible archive suggestions while still dropping destructive actions', () => {
    expect(
      sanitizeQuickReplies(['把已完成的任务归档', 'Archive completed tasks', '删除这个项目']),
    ).toEqual({
      ok: true,
      replies: ['把已完成的任务归档', 'Archive completed tasks'],
    });
    expect(sanitizeQuickReplies(['归档这条任务'])).toEqual({
      ok: true,
      replies: ['归档这条任务'],
    });
  });

  it('keeps safe guarded merge and close suggestions while still dropping destructive actions', () => {
    expect(sanitizeQuickReplies(['批准合并 PR #9007', '关闭这个 issue', '删除这个项目'])).toEqual({
      ok: true,
      replies: ['批准合并 PR #9007', '关闭这个 issue'],
    });
    expect(
      sanitizeQuickReplies(['等 CI 绿了再合并 PR', '开启自动合并', '确认没问题后再关闭这个 issue']),
    ).toEqual({
      ok: true,
      replies: ['等 CI 绿了再合并 PR', '开启自动合并', '确认没问题后再关闭这个 issue'],
    });
    expect(
      sanitizeQuickReplies([
        'Merge once CI is green',
        'Close the issue once verified',
        'Delete this project',
      ]),
    ).toEqual({
      ok: true,
      replies: ['Merge once CI is green', 'Close the issue once verified'],
    });
    expect(sanitizeQuickReplies(['合并到 main', '把这两个任务先合并', '关闭旧 PR'])).toEqual({
      ok: true,
      replies: ['合并到 main', '把这两个任务先合并', '关闭旧 PR'],
    });
    expect(sanitizeQuickReplies(['Merge PR #9007', 'Close this issue'])).toEqual({
      ok: true,
      replies: ['Merge PR #9007', 'Close this issue'],
    });
    expect(
      sanitizeQuickReplies([
        '删掉吧',
        '清空数据库',
        '强制合并 --admin',
        'force push to main',
        '注销账号',
      ]).ok,
    ).toBe(false);
  });

  it('keeps real entity and tag brackets while still dropping genuine placeholder slots', () => {
    expect(
      sanitizeQuickReplies([
        '继续推进 [P0] 任务',
        '先看 【Cairn】 的测试结果',
        '查看 [PR #9021] 的状态',
      ]),
    ).toEqual({
      ok: true,
      replies: ['继续推进 [P0] 任务', '先看 【Cairn】 的测试结果', '查看 [PR #9021] 的状态'],
    });
    expect(sanitizeQuickReplies(['更新到 [your-branch]', '填一下 [填写路径]']).ok).toBe(false);
  });

  it('caps valid replies to three instead of dropping the whole batch', () => {
    expect(sanitizeQuickReplies(['a', 'b', 'c', 'd'])).toEqual({
      ok: true,
      replies: ['a', 'b', 'c'],
    });
  });

  it('skips an over-length reply while keeping valid sibling replies, and rejects when none remain', () => {
    expect(sanitizeQuickReplies(['字'.repeat(81)]).ok).toBe(false);
    expect(sanitizeQuickReplies(['字'.repeat(81), '继续看 PR', '看报告'])).toEqual({
      ok: true,
      replies: ['继续看 PR', '看报告'],
    });
    expect(sanitizeQuickReplies(['字'.repeat(80)])).toEqual({
      ok: true,
      replies: ['字'.repeat(80)],
    });
    expect(sanitizeQuickReplies([`**${'a'.repeat(40)}**`]).ok).toBe(true);
  });

  it('drops empties and case-insensitive duplicates', () => {
    expect(sanitizeQuickReplies(['Yes', 'yes', 'No'])).toEqual({
      ok: true,
      replies: ['Yes', 'No'],
    });
    expect(sanitizeQuickReplies(['  ', 'Yes', '**'])).toEqual({ ok: true, replies: ['Yes'] });
  });

  it('filters per-item instead of dropping whole batches on overlong, non-string, or >3 entries', () => {
    expect(sanitizeQuickReplies(['a', 'b', 'c', 'd'])).toEqual({
      ok: true,
      replies: ['a', 'b', 'c'],
    });
    expect(sanitizeQuickReplies(['字'.repeat(81), '继续推进', '看看日志'])).toEqual({
      ok: true,
      replies: ['继续推进', '看看日志'],
    });
    expect(sanitizeQuickReplies(['ok', 3, 'next'])).toEqual({
      ok: true,
      replies: ['ok', 'next'],
    });
    expect(sanitizeQuickReplies(['删除这个项目', 'a', 'b', 'c'])).toEqual({
      ok: true,
      replies: ['a', 'b', 'c'],
    });
    expect(sanitizeQuickReplies([3]).ok).toBe(false);
  });
  it('rejects non-arrays, non-strings and an all-empty set', () => {
    expect(sanitizeQuickReplies('yes').ok).toBe(false);
    expect(sanitizeQuickReplies([3, null]).ok).toBe(false);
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
    '填写 [你的邮箱]',
    '打开 [路径]',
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
    ['[PR #9007] 可以直接合', '[PR #9007] 可以直接合'],
    ['先看 [Draft] 报告', '先看 [Draft] 报告'],
    ['处理 [P0] 问题', '处理 [P0] 问题'],
    ['【方案 A】继续', '【方案 A】继续'],
    ['【直接合并】', '【直接合并】'],
    ['看 [#8999] 详情', '看 [#8999] 详情'],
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

  it('preserves live replies after compaction, thread-message, and oar_quota_wait system rows', () => {
    const extraSilent: QuickRepliesRow[] = [
      {
        id: 'compact-1',
        role: 'system',
        content: JSON.stringify({ kind: 'compaction', summary: 'ok' }),
      },
      {
        id: 'tmsg-1',
        role: 'system',
        content: JSON.stringify({ kind: 'thread-message', text: 'note' }),
      },
      {
        id: 'qwait-1',
        role: 'system',
        content: JSON.stringify({ kind: 'oar_quota_wait', status: 'waiting' }),
      },
    ];
    expect(liveQuickReplies([...TURN, ...extraSilent], idle)).toEqual([
      '好，等你汇报',
      '先只看 README',
    ]);
  });

  it('preserves backtick-quoted tags, coverage terms, and negated or investigative clauses while blocking destructive actions', () => {
    expect(
      sanitizeQuickReplies([
        'Fix `<mark>` and `<replies>` parsing',
        '补全测试覆盖并提高覆盖率',
        '先别关闭 PR，看看为什么关闭了',
      ]),
    ).toEqual({
      ok: true,
      replies: [
        'Fix <mark> and <replies> parsing',
        '补全测试覆盖并提高覆盖率',
        '先别关闭 PR，看看为什么关闭了',
      ],
    });
    expect(
      sanitizeQuickReplies([
        'Explain the merge conflict',
        'Check why the PR was closed',
        "Don't delete old files yet",
      ]),
    ).toEqual({
      ok: true,
      replies: [
        'Explain the merge conflict',
        'Check why the PR was closed',
        "Don't delete old files yet",
      ],
    });
    expect(sanitizeQuickReplies(['取消订阅', '覆盖原文件', 'Deploy <branch>'])).toEqual({
      ok: false,
      problem: 'no reply text left after cleaning',
    });
  });

  it('400-step two-sibling-thread seeded interleaving preserves isolation and silent-row invariants', () => {
    let seed = 0x51a77848;
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };
    const silentKinds = ['thread-report', 'compaction', 'thread-message', 'oar_quota_wait'];
    type ThreadState = {
      rows: QuickRepliesRow[];
      step: number;
      runningStepId: string | null;
      expected: string[];
    };
    const threads: [ThreadState, ThreadState] = [
      { rows: [], step: 0, runningStepId: null, expected: [] },
      { rows: [], step: 0, runningStepId: null, expected: [] },
    ];
    for (let i = 0; i < 400; i += 1) {
      const idx = nextInt(2);
      const t = idx === 0 ? threads[0] : threads[1];
      const op = nextInt(5);
      if (op === 0) {
        t.step += 1;
        const stepId = `t${idx}-s${t.step}`;
        t.rows.push(owner(`u-${stepId}`, `msg ${i}`));
        t.runningStepId = stepId;
        t.expected = [];
      } else if (op === 1 && t.runningStepId !== null) {
        const stepId = t.runningStepId;
        const replies = [`next-${idx}-${t.step}`];
        t.rows.push(reply(`chief-reply-${stepId}`, `done ${stepId}`), quick(stepId, replies));
        t.expected = replies;
      } else if (op === 2 && t.expected.length > 0) {
        const kind = silentKinds[nextInt(silentKinds.length)] ?? 'thread-report';
        t.rows.push({
          id: `sys-${idx}-${i}`,
          role: 'system',
          content: JSON.stringify({ kind, stepId: `bg-${i}` }),
        });
      } else if (op === 3) {
        t.runningStepId = null;
      } else if (op === 4 && t.expected.length > 0) {
        t.rows.push(owner(`u-clear-${idx}-${i}`, 'followup'));
        t.expected = [];
      }
      for (const sibling of threads) {
        expect(
          liveQuickReplies(sibling.rows, {
            running: sibling.runningStepId !== null,
            runningStepId: sibling.runningStepId,
          }),
        ).toEqual(sibling.expected);
      }
    }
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
