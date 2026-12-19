import { chatBubbleGroups, mayContainUnbubbledBlock } from '../src/lib/markdown.js';
import { describe, expect, it } from 'vitest';
import { bubbleRuns } from '../src/coordinator/bubble-runs.js';
import type { GroupedRow } from '../src/coordinator/thread-activity.js';

const HOUR = 60 * 60_000;

function rows(items: GroupedRow['item'][]): GroupedRow[] {
  return items.map((item, i) => ({ item, i }));
}

describe('bubbleRuns', () => {
  it('joins consecutive messages of one author and breaks on another author', () => {
    const runs = bubbleRuns(
      rows([
        { kind: 'user', text: 'a' },
        { kind: 'user', text: 'b' },
        { kind: 'robot', paragraphs: [], seconds: '' },
        { kind: 'robot', paragraphs: [], seconds: '' },
        { kind: 'user', text: 'c' },
      ]),
      null,
    );
    expect(runs).toEqual([
      { joinsPrev: false, joinsNext: true },
      { joinsPrev: true, joinsNext: false },
      { joinsPrev: false, joinsNext: true },
      { joinsPrev: true, joinsNext: false },
      { joinsPrev: false, joinsNext: false },
    ]);
  });

  it('a time divider or a status row breaks the run while replies with inline started tasks and hidden subagent tools join naturally', () => {
    const taskRobot: GroupedRow['item'] = { kind: 'robot', paragraphs: [], seconds: '' };
    const subagentRobot: GroupedRow['item'] = {
      kind: 'robot',
      paragraphs: [],
      seconds: '',
      tools: [
        {
          label: 'sub',
          subagent: { label: 'Explore', status: 'completed', toolCalls: 2 },
        },
      ],
    };
    const runs = bubbleRuns(
      rows([
        { kind: 'user', text: 'a', createdAt: 0 },
        { kind: 'user', text: 'b', createdAt: 2 * HOUR },
        { kind: 'note', text: 'n' },
        { kind: 'user', text: 'c' },
        { kind: 'robot', paragraphs: [], seconds: '' },
        taskRobot,
        subagentRobot,
      ]),
      null,
      { startedBy: new Map([[taskRobot, ['todo-1']]]) },
    );
    expect(runs.map((run) => run.joinsPrev)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
      true,
    ]);
    expect(runs[4]).toEqual({ joinsPrev: false, joinsNext: true });
    expect(runs[5]).toEqual({ joinsPrev: true, joinsNext: true });
    expect(runs[6]).toEqual({ joinsPrev: true, joinsNext: false });
  });

  it('joins consecutive robot replies when only non-subagent tools or hidden rows sit between them', () => {
    const r1: GroupedRow['item'] = { kind: 'robot', id: 'r1', markdown: 'one', seconds: '' };
    const r2: GroupedRow['item'] = {
      kind: 'robot',
      id: 'r2',
      markdown: 'two',
      seconds: '',
      tools: [{ label: 'usage' }],
    };
    const r3: GroupedRow['item'] = { kind: 'robot', id: 'r3', markdown: 'three', seconds: '' };
    const runs = bubbleRuns(
      rows([
        r1,
        { kind: 'thinking', text: 'internal thought' },
        r2,
        { kind: 'thinking-group', texts: ['a', 'b'] },
        { kind: 'chat-block', id: 'cb1', tool: 'diff', state: 'failed' },
        { kind: 'error', id: 'e1', text: 'boom' },
        r3,
      ]),
      null,
      { cardFailure: 'e1' },
    );
    expect(runs[0]).toEqual({ joinsPrev: false, joinsNext: true });
    expect(runs[2]).toEqual({ joinsPrev: true, joinsNext: true });
    expect(runs[6]).toEqual({ joinsPrev: true, joinsNext: false });
  });

  it('C56: the typing bubble joins the reply above it unless it carries a blocked notice', () => {
    const reply: GroupedRow['item'] = { kind: 'robot', id: 'r1', markdown: 'one', seconds: '' };
    const typing: GroupedRow['item'] = { kind: 'streaming', label: '正在回复' };
    const blocked: GroupedRow['item'] = { kind: 'streaming', label: '等额度', blocked: true };
    expect(bubbleRuns(rows([reply, typing]), null)).toEqual([
      { joinsPrev: false, joinsNext: true },
      { joinsPrev: true, joinsNext: false },
    ]);
    expect(bubbleRuns(rows([reply, blocked]), null)).toEqual([
      { joinsPrev: false, joinsNext: false },
      { joinsPrev: false, joinsNext: false },
    ]);
    expect(bubbleRuns(rows([{ kind: 'user', text: 'a' }, typing]), null)[1]).toEqual({
      joinsPrev: false,
      joinsNext: false,
    });
  });

  it('keeps consecutive replies joined even when the second reply carries inline started tasks', () => {
    const r1: GroupedRow['item'] = { kind: 'robot', id: 'r1', markdown: 'one', seconds: '' };
    const r2: GroupedRow['item'] = { kind: 'robot', id: 'r2', markdown: 'two', seconds: '' };
    const runs = bubbleRuns(rows([r1, r2]), null, { startedBy: new Map([[r2, ['todo-1']]]) });
    expect(runs).toEqual([
      { joinsPrev: false, joinsNext: true },
      { joinsPrev: true, joinsNext: false },
    ]);
  });

  it('keeps the 12px block gap when a robot reply starts or ends with a table or code block', () => {
    const table = '多列运行状态：\n\n| 任务 | 状态 |\n|---|---|\n| 重试 | 进行中 |';
    const runs = bubbleRuns(
      rows([
        { kind: 'robot', id: 'r1', markdown: table, seconds: '' },
        { kind: 'robot', id: 'r2', markdown: '调整前后对比：', seconds: '' },
        { kind: 'robot', id: 'r3', markdown: '```sh\ncurl -s localhost\n```', seconds: '' },
        { kind: 'robot', id: 'r4', markdown: '处理完了。', seconds: '' },
        { kind: 'robot', id: 'r5', markdown: '再补一句。', seconds: '' },
      ]),
      null,
    );
    expect(runs).toEqual([
      { joinsPrev: false, joinsNext: false },
      { joinsPrev: false, joinsNext: false, blockGap: true },
      { joinsPrev: false, joinsNext: false, blockGap: true },
      { joinsPrev: false, joinsNext: true, blockGap: true },
      { joinsPrev: true, joinsNext: false },
    ]);
  });

  it('keeps the block gap between a table reply and a following plain-text question bubble', () => {
    const table = '状态如下：\n\n| 项目 | 结果 |\n|---|---|\n| web | 通过 |';
    const runs = bubbleRuns(
      rows([
        { kind: 'robot', id: 'r1', markdown: table, seconds: '' },
        {
          kind: 'question',
          id: 'q1',
          requestId: 'req-1',
          status: 'pending',
          questions: [{ header: '', question: '要继续部署吗？', options: [] }],
          answers: null,
        },
      ]),
      null,
    );
    expect(runs).toEqual([
      { joinsPrev: false, joinsNext: false },
      { joinsPrev: false, joinsNext: false, blockGap: true },
    ]);
  });

  it('a table-edged reply still joins a following typing row and diff/chart chat blocks', () => {
    const table = '多列运行状态：\n\n| 任务 | 状态 |\n|---|---|\n| 重试 | 进行中 |';
    expect(
      bubbleRuns(
        rows([
          { kind: 'robot', id: 'r1', markdown: table, seconds: '' },
          { kind: 'streaming', label: '处理中…' },
        ]),
        null,
      ),
    ).toEqual([
      { joinsPrev: false, joinsNext: true },
      { joinsPrev: true, joinsNext: false },
    ]);
    expect(
      bubbleRuns(
        rows([
          { kind: 'robot', id: 'r1', markdown: table, seconds: '' },
          { kind: 'chat-block', id: 'cb1', tool: 'diff', state: 'pending' },
          { kind: 'robot', id: 'r2', markdown: table, seconds: '' },
          { kind: 'chat-block', id: 'cb2', tool: 'chart', state: 'pending' },
        ]),
        null,
      ),
    ).toEqual([
      { joinsPrev: false, joinsNext: true },
      { joinsPrev: true, joinsNext: true },
      { joinsPrev: true, joinsNext: true },
      { joinsPrev: true, joinsNext: false },
    ]);
  });

  it('keeps user-to-robot and robot-to-user transitions unjoined', () => {
    const runs = bubbleRuns(
      rows([
        { kind: 'user', text: 'u1' },
        { kind: 'robot', markdown: 'r1', seconds: '' },
        { kind: 'user', text: 'u2' },
      ]),
      null,
    );
    expect(runs).toEqual([
      { joinsPrev: false, joinsNext: false },
      { joinsPrev: false, joinsNext: false },
      { joinsPrev: false, joinsNext: false },
    ]);
  });

  it('carries the clock from earlier rows', () => {
    const runs = bubbleRuns(rows([{ kind: 'user', text: 'a', createdAt: 3 * HOUR }]), 0);
    expect(runs).toEqual([{ joinsPrev: false, joinsNext: false }]);
  });

  it('an answered question is a receipt that joins neither the reply before it nor the message after it', () => {
    const answered = {
      kind: 'question' as const,
      requestId: 'q1',
      status: 'answered' as const,
      questions: [],
      answers: [{ header: 'Theme', choices: ['Dark'] }],
    };
    const runs = bubbleRuns(
      rows([
        { kind: 'robot', paragraphs: [], seconds: '' },
        answered,
        { kind: 'user', text: 'a' },
        { kind: 'user', text: 'b' },
      ]),
      null,
    );
    expect(runs.map((run) => run.joinsPrev)).toEqual([false, false, false, true]);
  });

  it('marks a chat-app origin once, under the last message of a same-channel run', () => {
    const runs = bubbleRuns(
      rows([
        { kind: 'user', text: 'typed here' },
        { kind: 'user', text: 'from slack', channel: 'slack' },
        { kind: 'robot', paragraphs: [], seconds: '' },
        { kind: 'user', text: 'test', channel: 'wechat' },
        { kind: 'user', text: 'and the CI', channel: 'wechat' },
        { kind: 'user', text: 'back on the web' },
      ]),
      null,
    );
    expect(runs.map((run) => run.continuesChannel === true)).toEqual([
      false,
      false,
      false,
      true,
      false,
      false,
    ]);
  });
});

describe('mayContainUnbubbledBlock', () => {
  it('detects prototype-entry attachment links so they stay unbubbled', () => {
    const md = '已完成修改\n\n[交互原型.html](attachment:proto-1)';
    expect(mayContainUnbubbledBlock(md)).toBe(true);
    const groups = chatBubbleGroups(md);
    expect(groups.map((g) => ({ bubble: g.bubble, kinds: g.blocks.map((b) => b.kind) }))).toEqual([
      { bubble: true, kinds: ['para'] },
      { bubble: false, kinds: ['prototype-entry'] },
    ]);
  });
});
