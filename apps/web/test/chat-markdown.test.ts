import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AgentRecord, ChiefGetResponse, ChiefThread } from '@cairn/shared';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, test } from 'vitest';
import { mapChief, mapChiefStream, type MessageRow } from '../src/api/mappers.js';
import { ChatMarkdown } from '../src/detail/chat-markdown.js';
import type { ChiefStreamItem } from '../src/types/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  type ChatBlock,
  inlineSegments,
  parseChatMarkdown,
} from '../src/lib/markdown.js';

type Shape = { ordered: boolean; items: { text: string; children: Shape[] }[] };

function shapeOf(blocks: ChatBlock[]): Shape[] {
  return blocks.flatMap((block) =>
    block.kind === 'list'
      ? [
          {
            ordered: block.ordered,
            items: block.items.map((item) => ({
              text: item.blocks
                .flatMap((b) => (b.kind === 'para' ? b.segments.map((s) => s.text) : []))
                .join(''),
              children: shapeOf(item.blocks),
            })),
          },
        ]
      : [],
  );
}

const shape = (text: string) => shapeOf(parseChatMarkdown(text));

function cellTexts(row: { text: string }[][]): string[] {
  return row.map((cell) => cell.map((s) => s.text).join(''));
}

const NOW = 1_758_000_000_000;
let msgSeq = 0;
function msg(role: MessageRow['role'], content: unknown, at = NOW): MessageRow {
  msgSeq += 1;
  return { id: `msg-${msgSeq}`, role, content, createdAt: at };
}

const AGENT: AgentRecord = {
  id: 'agent-1',
  displayName: 'r5-scribe',
  description: null,
  status: 'active',
  avatarUrl: null,
  provider: 'r3-gw',
  modelId: 'claude-sonnet-5',
  thinkingLevel: null,
  tools: [],
  secrets: [],
  defaultSkill: null,
  skillsAllowlist: null,
};

const ENV: ChiefGetResponse = {
  chief: {
    id: 'chief-u1-t1',
    userId: 'u1',
    teamId: 't1',
    agent: { agentId: 'agent-1' },
    lastTurnAt: null,
    createdAt: NOW,
    tz: null,
  },
  agentActor: AGENT,
  context: null,
  watches: [],
  wakes: [],
  orchestration: { homeMachineId: null, activity: [] },
};

function thread(activeRun: ChiefThread['activeRun']): ChiefThread {
  return {
    id: 'chief-aaa',
    chiefId: 'chief-u1-t1',
    userId: 'u1',
    teamId: 't1',
    title: '线程甲',
    createdAt: NOW,
    updatedAt: NOW,
    lastTurnAt: null,
    session: { runtime: 'pi', id: 's1', openedAt: NOW },
    pendingSessionResumeAt: null,
    toolDefHashes: {},
    toolResultHashes: {},
    activeRun,
  };
}

function robotItems(items: ChiefStreamItem[]) {
  return items.filter((i): i is Extract<ChiefStreamItem, { kind: 'robot' }> => i.kind === 'robot');
}

function userItems(items: ChiefStreamItem[]) {
  return items.filter((i): i is Extract<ChiefStreamItem, { kind: 'user' }> => i.kind === 'user');
}

function streamingItems(items: ChiefStreamItem[]) {
  return items.filter(
    (i): i is Extract<ChiefStreamItem, { kind: 'streaming' }> => i.kind === 'streaming',
  );
}

function row(id: string, role: MessageRow['role'], content: unknown, at = NOW): MessageRow {
  return { id, role, content, createdAt: at };
}

describe('markdown lists (CommonMark nesting from the parser)', () => {
  it('nests an indented bullet under the ordered item above it and keeps numbering in one list', () => {
    expect(shape('1. one\n   - child\n2. two')).toEqual([
      {
        ordered: true,
        items: [
          { text: 'one', children: [{ ordered: false, items: [{ text: 'child', children: [] }] }] },
          { text: 'two', children: [] },
        ],
      },
    ]);
  });

  it('starts a new list when the kind changes at the same depth', () => {
    expect(shape('- a\n- b\n1. c')).toEqual([
      { ordered: false, items: [{ text: 'a', children: [] }, { text: 'b', children: [] }] },
      { ordered: true, items: [{ text: 'c', children: [] }] },
    ]);
  });

  it('keeps a leading indented item in the list that follows it (up to three spaces is the same level)', () => {
    expect(shape('  - deep\n- top')).toEqual([
      { ordered: false, items: [{ text: 'deep', children: [] }, { text: 'top', children: [] }] },
    ]);
  });

  it('closes several levels at once when the indent drops back to the top', () => {
    expect(shape('- a\n  - b\n    - c\n- d')).toEqual([
      {
        ordered: false,
        items: [
          {
            text: 'a',
            children: [
              {
                ordered: false,
                items: [
                  {
                    text: 'b',
                    children: [{ ordered: false, items: [{ text: 'c', children: [] }] }],
                  },
                ],
              },
            ],
          },
          { text: 'd', children: [] },
        ],
      },
    ]);
  });

  it('keeps the start number of an ordered list', () => {
    const [list] = parseChatMarkdown('3. three\n4. four');
    expect(list?.kind === 'list' && list.start).toBe(3);
  });
});

describe('parseChatMarkdown GFM tables', () => {
  it('renders a multi-line pipe table as a table block', () => {
    const blocks = parseChatMarkdown(
      ['| 名称 | 状态 | CLI 版本 |', '| --- | --- | --- |', '| omarchy | 在线 | 0.2.3 |'].join(
        '\n',
      ),
    );
    expect(blocks).toHaveLength(1);
    const table = blocks[0];
    expect(table?.kind).toBe('table');
    if (table?.kind !== 'table') return;
    expect(cellTexts(table.header)).toEqual(['名称', '状态', 'CLI 版本']);
    expect(table.align).toEqual([null, null, null]);
    expect(table.rows).toHaveLength(1);
    expect(cellTexts(table.rows[0] ?? [])).toEqual(['omarchy', '在线', '0.2.3']);
  });

  it('expands collapsed || row joins into the same table', () => {
    const blocks = parseChatMarkdown(
      '| 名称 | 状态 | CLI 版本 || --- | --- | --- || omarchy | 在线 | 0.2.3 |',
    );
    expect(blocks).toHaveLength(1);
    const table = blocks[0];
    expect(table?.kind).toBe('table');
    if (table?.kind !== 'table') return;
    expect(cellTexts(table.header)).toEqual(['名称', '状态', 'CLI 版本']);
    expect(cellTexts(table.rows[0] ?? [])).toEqual(['omarchy', '在线', '0.2.3']);
  });

  it('keeps alignment markers from the separator row', () => {
    const blocks = parseChatMarkdown(
      ['| left | center | right |', '| :--- | :---: | ---: |', '| a | b | c |'].join('\n'),
    );
    const table = blocks[0];
    expect(table?.kind).toBe('table');
    if (table?.kind !== 'table') return;
    expect(table.align).toEqual(['left', 'center', 'right']);
  });

  it('preserves empty cells in multi-line tables', () => {
    const blocks = parseChatMarkdown(['| a | | c |', '| --- | --- | --- |', '| 1 | 2 |  |'].join('\n'));
    const table = blocks[0];
    expect(table?.kind).toBe('table');
    if (table?.kind !== 'table') return;
    expect(cellTexts(table.header)).toEqual(['a', '', 'c']);
    expect(cellTexts(table.rows[0] ?? [])).toEqual(['1', '2', '']);
  });

  it('parses inline markup inside cells', () => {
    const blocks = parseChatMarkdown(['| **Name** | `id` |', '| --- | --- |', '| x | y |'].join('\n'));
    const table = blocks[0];
    expect(table?.kind).toBe('table');
    if (table?.kind !== 'table') return;
    expect(table.header[0]).toEqual([{ text: 'Name', style: 'strong' }]);
    expect(table.header[1]).toEqual([{ text: 'id', style: 'code' }]);
  });

  it('leaves a header without a separator as a paragraph', () => {
    const blocks = parseChatMarkdown('| a | b |\n| c | d |');
    expect(blocks.every((b) => b.kind !== 'table')).toBe(true);
    expect(blocks.some((b) => b.kind === 'para')).toBe(true);
  });

  it('does not treat || inside a lone row as a table without a separator', () => {
    const blocks = parseChatMarkdown('| a || b |');
    expect(blocks.every((b) => b.kind !== 'table')).toBe(true);
  });

  it('keeps fence contents literal, including pipe tables', () => {
    const src = ['```', '| a | b |', '| --- | --- |', '| 1 | 2 |', '```'].join('\n');
    const blocks = parseChatMarkdown(src);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe('code');
    if (blocks[0]?.kind !== 'code') return;
    expect(blocks[0].text).toContain('| a | b |');
  });

  it('stops the table body at a blank line', () => {
    const blocks = parseChatMarkdown(
      ['| a | b |', '| --- | --- |', '| 1 | 2 |', '', 'after'].join('\n'),
    );
    expect(blocks.map((b) => b.kind)).toEqual(['table', 'para']);
    if (blocks[1]?.kind !== 'para') return;
    expect(blocks[1].segments.map((s) => s.text).join('')).toBe('after');
  });

  it('rejects collapsed || when column counts disagree after expansion', () => {
    const blocks = parseChatMarkdown('| a || b || --- | --- | --- || 1 | 2 |');
    expect(blocks.every((b) => b.kind !== 'table')).toBe(true);
  });
});

describe('inlineSegments strong and todo-mention slots (#650, #675)', () => {
  test('F-A1 **bold** splits into strong segments, stars no longer leak literally nor get stripped only', () => {
    const segs = inlineSegments('**项目**: [凭证链路验证]');
    expect(segs).toContainEqual({ text: '项目', style: 'strong' });
    expect(segs.map((s) => s.text).join('')).not.toContain('**');
    expect(segs.map((s) => s.text).join('')).toContain(': [凭证链路验证]');
  });

  test('F-A2 ** inside a code span stays literal (backticks win)', () => {
    const segs = inlineSegments('运行 `grep **` 输出');
    const code = segs.find((s) => s.style === 'code');
    expect(code?.text).toBe('grep **');
    expect(segs.filter((s) => s.style === 'strong')).toHaveLength(0);
  });

  test('F-A3 bold chains across code spans unbroken', () => {
    const segs = inlineSegments('**使用 `npm i` 安装**');
    expect(segs).toEqual([
      { text: '使用 ', style: 'strong' },
      { text: 'npm i', style: 'code' },
      { text: ' 安装', style: 'strong' },
    ]);
  });

  test('F-A4 mention recipe still yields chips (unbroken inside or outside strong)', () => {
    const plain = inlineSegments('派给 [scribe](agent:a1) 承接');
    expect(plain).toContainEqual({
      text: 'scribe',
      style: 'mention',
      mentionKind: 'agent',
      mentionId: 'a1',
    });
    const bolded = inlineSegments('**由 [scribe](agent:a1) 承接**');
    expect(bolded).toContainEqual({
      text: 'scribe',
      style: 'mention',
      mentionKind: 'agent',
      mentionId: 'a1',
    });
    expect(bolded.map((s) => s.text).join('')).not.toContain('**');
  });

  test('markup-free text rows unchanged (regression pin)', () => {
    expect(inlineSegments('纯文本')).toEqual([{ text: '纯文本' }]);
    expect(inlineSegments('带 `code` 的文本')).toEqual([
      { text: '带 ' },
      { text: 'code', style: 'code' },
      { text: ' 的文本' },
    ]);
  });

  test('a lone ** stays literal (odd delimiter count does not swallow the tail segment)', () => {
    const segs = inlineSegments('a ** b');
    expect(segs.map((s) => s.text).join('')).toBe('a ** b');
    expect(segs.filter((s) => s.style === 'strong')).toHaveLength(0);
  });

  test('F-C1/C2 [#n](todo:id) splits out a mention segment — label verbatim + entity id riding along', () => {
    const segs = inlineSegments('已创建并派工 [#24](todo:t24)，进入复核');
    expect(segs).toContainEqual({
      text: '#24',
      style: 'mention',
      mentionKind: 'todo',
      mentionId: 't24',
    });
    expect(segs.map((s) => s.text).join('')).not.toContain('](');
  });

  test('F-C1 todo mentions inside strong still yield chips (same law as F-A4)', () => {
    const bolded = inlineSegments('**由 [#1](todo:r3-legacy-1) 承接**');
    expect(bolded).toContainEqual({
      text: '#1',
      style: 'mention',
      mentionKind: 'todo',
      mentionId: 'r3-legacy-1',
    });
    expect(bolded.map((s) => s.text).join('')).not.toContain('**');
  });

  test('F-C3 bare #N in prose is not a mention (the regex does not over-match)', () => {
    expect(inlineSegments('任务 #12 停在 review，另见 PR #487')).toEqual([
      { text: '任务 #12 停在 review，另见 PR #487' },
    ]);
  });

  test('F-C4 adjacent schemes and empty ids stay literal (todos: / todo: without id do not match)', () => {
    const near = inlineSegments('[伪链](todos:t1) 保持字面');
    expect(near.filter((s) => s.style === 'mention')).toHaveLength(0);
    expect(near.map((s) => s.text).join('')).toContain('[伪链](todos:t1)');
    const empty = inlineSegments('[x](todo:) 保持字面');
    expect(empty.filter((s) => s.style === 'mention')).toHaveLength(0);
    expect(empty.map((s) => s.text).join('')).toContain('[x](todo:)');
  });

  test('F-C5 the four legacy schemes still yield segments carrying the wire id (contract-extension regression pin)', () => {
    const segs = inlineSegments(
      '[scribe](agent:a1) [proj](project:p1) [sk](skill:s1) [box](machine:m1)',
    );
    expect(segs).toContainEqual({
      text: 'scribe',
      style: 'mention',
      mentionKind: 'agent',
      mentionId: 'a1',
    });
    expect(segs).toContainEqual({
      text: 'proj',
      style: 'mention',
      mentionKind: 'project',
      mentionId: 'p1',
    });
    expect(segs).toContainEqual({ text: 'sk', style: 'mention', mentionKind: 'skill', mentionId: 's1' });
    expect(segs).toContainEqual({
      text: 'box',
      style: 'mention',
      mentionKind: 'machine',
      mentionId: 'm1',
    });
  });

  test('F-D4 javascript: pseudo-links do not become mention segments (scheme whitelist, degradation negative case)', () => {
    const segs = inlineSegments('别点 [click](javascript:alert(1)) 这个');
    expect(segs.filter((s) => s.style === 'mention')).toHaveLength(0);
    expect(segs.map((s) => s.text).join('')).toContain('[click](javascript:alert(1))');
  });
});

describe('mapChief and mapChiefStream markdown & presence slots (#650, #739, #742)', () => {
  test('F-A6 assistant rows enter the markdown slot (source verbatim), no more hand-rolled paragraphs/bullets', () => {
    const text = '## 报告\n\n- **项目**: 凭证链路验证\n- 次要点';
    const items = mapChiefStream([msg('assistant', text)]);
    const robots = robotItems(items);
    expect(robots).toHaveLength(1);
    expect(robots[0]?.markdown).toBe(text);
    expect(robots[0]?.paragraphs).toBeUndefined();
    expect(robots[0]?.seconds).toBe('');
  });

  test('F-A5 toolcall rows still buffer into the next robot row collapsed face', () => {
    const items = mapChiefStream([
      msg('assistant', {
        kind: 'toolcall',
        call: { id: 'c1', name: 'create_todo', arguments: {}, startedAt: NOW, endedAt: NOW + 2000 },
      }),
      msg('assistant', '已创建并派工'),
    ]);
    const robots = robotItems(items);
    expect(robots).toHaveLength(1);
    expect(robots[0]?.tools).toEqual([{ label: 'create_todo', seconds: 2 }]);
  });

  test('F-A5 user rows / chief_turn_error rows project unchanged (regression pin)', () => {
    const items = mapChiefStream([
      msg('user', '帮我写 CONTRIBUTING.md'),
      msg('system', JSON.stringify({ kind: 'chief_turn_error', message: '400 协议不支持' })),
    ]);
    expect(items[0]).toMatchObject({ kind: 'user', text: '帮我写 CONTRIBUTING.md' });
    expect(items[1]).toMatchObject({ kind: 'error', text: '400 协议不支持' });
  });

  const opts = (activeRun: ChiefThread['activeRun'], activeThreadId: string | null = 'chief-aaa') => ({
    threads: [thread(activeRun)],
    activeThreadId,
    messages: [msg('user', '派一下')],
  });

  test.each([false, true])('a live resumed response follows its projected boundary: %s', (boundary) => {
    const messages = [row('user-wake', 'user', '[wake:failed] provenance=watch:other')];
    if (boundary) messages.push(row('user-resumed', 'system', ''));
    const content = mapChief(ENV, {
      ...opts({ phase: 'chief' }),
      messages,
      liveThinking: 'Checking the request.',
    });
    expect(robotItems(content.stream ?? [])).toHaveLength(0);
    expect((content.stream ?? []).some((item) => item.kind === 'thinking')).toBe(boundary);
  });

  test('a turn in flight shows the working row and no partial reply bubble', () => {
    const stream = mapChief(ENV, opts({ phase: 'chief' })).stream ?? [];
    expect(robotItems(stream)).toHaveLength(0);
    expect(stream[stream.length - 1]).toMatchObject({ kind: 'streaming', label: '处理中…' });
  });

  test('the full reply bubble appears once its message row is stored, and the presence row follows the run', () => {
    const stream =
      mapChief(ENV, {
        ...opts({ phase: 'chief' }),
        messages: [msg('user', '派一下'), msg('assistant', '验证完成，全部通过')],
      }).stream ?? [];
    expect(stream.at(-2)).toMatchObject({ kind: 'robot', markdown: '验证完成，全部通过' });
    expect(stream.at(-1)).toMatchObject({ kind: 'streaming' });
  });

  test('F4 presence row carries no seconds', () => {
    const stream = mapChief(ENV, opts({ phase: 'chief' })).stream ?? [];
    const last = stream[stream.length - 1];
    expect(last).toMatchObject({ kind: 'streaming', label: '处理中…' });
    expect((last as { seconds?: number }).seconds).toBeUndefined();
  });

  test('F2 activeRun null (turn settled) → no presence row even with empty buffer', () => {
    const stream = mapChief(ENV, opts(null)).stream ?? [];
    expect(streamingItems(stream)).toHaveLength(0);
  });

  test('settle law: the presence row follows the run, and the server settles the run with the final reply', () => {
    const settled =
      mapChief(ENV, {
        threads: [thread(null)],
        activeThreadId: 'chief-aaa',
        messages: [msg('user', '派一下'), msg('assistant', '验证完成，全部通过')],
      }).stream ?? [];
    expect(streamingItems(settled)).toHaveLength(0);
    expect(settled[settled.length - 1]).toMatchObject({ kind: 'robot' });
  });

  test('F6 new-topic view (activeThreadId null) → no stream, presence row leaves no residue', () => {
    const content = mapChief(ENV, opts({ phase: 'chief' }, null));
    expect(content.stream).toBeUndefined();
  });

  test('F-D1 user rows enter the markdown slot — source verbatim + rewind anchor id passed through', () => {
    const text = '派 [#16](todo:t16) 去处理，**优先** 检查';
    const items = mapChiefStream([row('u-post-1', 'user', text)]);
    const users = userItems(items);
    expect(users).toHaveLength(1);
    expect(users[0]?.markdown).toBe(text);
    expect(users[0]?.text).toBe(text);
    expect(users[0]?.id).toBe('u-post-1');
  });

  test('F-D2 the #667 dedup key ignores the slot — same-text POST + echo render exactly one', () => {
    const text = '派 [#16](todo:t16) 去处理';
    const items = mapChiefStream([
      row('AbCdEfGhIjKlMnOpQrStU', 'user', text, NOW),
      row('user-LFnKO1KhDH4F1HylsEAfY', 'user', text, NOW + 100),
      row('msg-r1', 'assistant', '已派工', NOW + 9000),
    ]);
    const users = userItems(items);
    expect(users).toHaveLength(1);
    expect(users[0]?.id).toBe('AbCdEfGhIjKlMnOpQrStU');
    expect(users[0]?.markdown).toBe(text);
  });

  test('F-D3 wake echo rows are hidden (#1784); a later multi-line user row is not flattened inside the slot', () => {
    const wake = '[wake:settle] 任务 #5「修复」已合并完成';
    const steer = '按这个改：\n\n- 圆角 8px\n- 悬停加过渡';
    const items = mapChiefStream([
      row('user-stepW', 'user', wake, NOW),
      row('u-post-2', 'user', steer, NOW + 5000),
    ]);
    const users = userItems(items);
    expect(users).toHaveLength(1);
    expect(users[0]?.markdown).toBe(steer);
  });

  test('a composer message steered into a wake turn ends the event turn, so its answer shows', () => {
    const items = mapChiefStream([
      row('user-stepW', 'user', '[wake:settle] 任务 #5「修复」已合并完成', NOW),
      row('u-steer', 'user', '顺便看下空列', NOW + 1000),
      row('msg-r1', 'assistant', '空列没问题', NOW + 2000),
    ]);
    expect(robotItems(items).map((item) => item.markdown)).toEqual(['空列没问题']);
  });

  test('F-D5 the render chain has zero dangerouslySetInnerHTML', () => {
    const web = resolve(import.meta.dirname, '..');
    const chain = [
      'src/coordinator/chief-conversation.tsx',
      'src/detail/chat-markdown.tsx',
      'src/detail/segments.tsx',
      'src/api/mappers.ts',
    ];
    for (const rel of chain) {
      expect(readFileSync(resolve(web, rel), 'utf8'), rel).not.toContain(
        'dangerouslySetInnerHTML',
      );
    }
  });
});

function renderMarkdown(text: string): string {
  const tree: ReactNode = createElement(MemoryRouter, {
    children: createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(ChatMarkdown, { text }),
    }),
  });
  return renderToStaticMarkup(tree);
}

describe('MarkdownTable layout (C46)', () => {
  test('cells share the reply width above a per-cell floor, and a path in a body cell breaks after each slash', () => {
    const html = renderMarkdown(
      [
        '| 作者 | 合计 | 所在目录 |',
        '| --- | ---: | --- |',
        '| xiechimon | 30 | `/Users/alex/.cairn/workspaces/nAvyCNGvVhHVS8i9PeLzX` |',
      ].join('\n'),
    );

    expect(html).toContain('data-testid="md-table"');
    expect(html).not.toContain('role="region"');
    expect(html).not.toContain('aria-label=');
    expect(html).toContain('overflow-x-auto overscroll-x-contain');
    expect(html).not.toContain('w-max');
    expect(html).not.toContain('max-w-64');
    expect(html).toContain(
      '<div class="whitespace-normal wrap-break-word" style="min-width:min(5.4em, var(--md-table-floor, 7rem))"><span>xiechimon</span></div>',
    );
    expect(html).toContain('/Users/<wbr/>alex/<wbr/>.cairn/<wbr/>workspaces/<wbr/>nAvyCNGvVhHVS8i9PeLzX');
    expect(html).toMatch(/<td class="[^"]*text-right">/);
  });
});

describe('a bare URL ends where the surrounding Chinese text starts', () => {
  test.each([
    [
      '我先用自带浏览器打开 https://example.com，然后截个图发给你。',
      'https://example.com',
      '，然后截个图发给你。',
    ],
    ['见 https://example.com/a?b=1。', 'https://example.com/a?b=1', '。'],
    ['（链接：https://example.com/docs）', 'https://example.com/docs', '）'],
    ['打开 www.example.com、再看', 'http://www.example.com', '、再看'],
    ['打开 https://example.com然后截图', 'https://example.com', '然后截图'],
    ['https://zh.wikipedia.org/wiki/中文，见上', 'https://zh.wikipedia.org/wiki/中文', '，见上'],
  ])('%s', (text, href, tail) => {
    const html = renderMarkdown(text);
    expect(html.match(/href="[^"]*"/g)).toEqual([`href="${href}"`]);
    expect(html).toContain(`</a><span>${tail}</span>`);
  });
});
