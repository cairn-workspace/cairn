import { describe, expect, it } from 'vitest';
import {
  type ChatBlock,
  chatBubbleGroups,
  inlineSegments,
  parseChatMarkdown,
  streamingBubbleGroups,
} from '../src/lib/markdown.js';

function kinds(text: string): ChatBlock['kind'][] {
  return parseChatMarkdown(text).map((block) => block.kind);
}

describe('markdown blocks through the maintained parser', () => {
  it('parses a blockquote with its inner paragraph', () => {
    const [quote] = parseChatMarkdown('> 这是一段引用');
    expect(quote?.kind).toBe('quote');
    if (quote?.kind !== 'quote') return;
    expect(quote.blocks).toEqual([{ kind: 'para', segments: [{ text: '这是一段引用' }] }]);
  });

  it('keeps every heading level', () => {
    const levels = parseChatMarkdown('# 一\n\n## 二\n\n### 三\n\n#### 四').map((block) =>
      block.kind === 'head' ? block.level : 0,
    );
    expect(levels).toEqual([1, 2, 3, 4]);
  });

  it('renders - [ ] and - [x] as a read-only task list', () => {
    const [list] = parseChatMarkdown('- [ ] 未完成\n- [x] 已完成');
    expect(list?.kind).toBe('list');
    if (list?.kind !== 'list') return;
    expect(list.items.map((item) => item.checked)).toEqual([false, true]);
    expect(list.items[0]?.blocks).toEqual([{ kind: 'para', segments: [{ text: '未完成' }] }]);
  });

  it("keeps the agent todo card for the agent's [~] and [/] progress markers", () => {
    const [tasks] = parseChatMarkdown('- [x] 查文档\n- [~] 写代码\n- [/] 跑测试\n- [ ] 开 PR');
    expect(tasks?.kind).toBe('tasks');
    if (tasks?.kind !== 'tasks') return;
    expect(tasks.items.map((item) => item.state)).toEqual(['done', 'doing', 'doing', 'todo']);
    expect(tasks.items.map((item) => item.segments.map((s) => s.text).join(''))).toEqual([
      '查文档',
      '写代码',
      '跑测试',
      '开 PR',
    ]);
  });

  it('splits a loose list into plain items and the agent card, stripping the markers', () => {
    const blocks = parseChatMarkdown('- 顶层要点\n  - 嵌套要点\n\n- [x] 查文档\n- [~] 写代码\n- [ ] 跑测试');
    expect(blocks.map((block) => block.kind)).toEqual(['list', 'tasks']);
    const tasks = blocks[1];
    if (tasks?.kind !== 'tasks') return;
    expect(tasks.items.map((item) => [item.state, item.segments.map((s) => s.text).join('')])).toEqual([
      ['done', '查文档'],
      ['doing', '写代码'],
      ['todo', '跑测试'],
    ]);
  });

  it('does not render raw HTML: tags stay literal text', () => {
    const blocks = parseChatMarkdown('<script>alert(1)</script>\n\n文字 <b>粗</b>');
    expect(blocks.map((block) => block.kind)).toEqual(['para', 'para']);
    const text = blocks
      .flatMap((block) => (block.kind === 'para' ? block.segments.map((s) => s.text) : []))
      .join('|');
    expect(text).toContain('<script>');
    expect(text).toContain('<b>');
    expect(blocks.flatMap((b) => (b.kind === 'para' ? b.segments : [])).every((s) => s.href === undefined)).toBe(true);
  });

  it('drops unsafe link schemes to literal text and keeps http(s) links', () => {
    const segs = inlineSegments('[a](javascript:alert(1)) [b](data:text/html,x) [c](https://example.com)');
    expect(segs.filter((s) => s.style === 'anchor')).toEqual([
      { text: 'c', style: 'anchor', href: 'https://example.com' },
    ]);
    expect(segs.map((s) => s.text).join('')).toContain('[a](javascript:alert(1))');
  });

  it('names a local file link by its file name, never by its path', () => {
    const link = (target: string, label = 'probe.mjs') => inlineSegments(`[${label}](${target})`);
    expect(link('file:///Users/alice/.cairn/workspaces/3f6a/probe.mjs')).toEqual([
      { text: 'probe.mjs', style: 'link' },
    ]);
    expect(link('file:///Users/alice/my%20notes/run%20report.md', '打开')).toEqual([
      { text: 'run report.md', style: 'link' },
    ]);
    expect(link('~/notes/plan.md')).toEqual([{ text: 'plan.md', style: 'link' }]);
    expect(link('/Users/alice/.cairn/workspaces/3f6a/probe.mjs?plain=1#L12')).toEqual([
      { text: 'probe.mjs', style: 'link' },
    ]);
    expect(link(String.raw`C:\Users\xmon\probe.mjs`)).toEqual([
      { text: 'probe.mjs', style: 'link' },
    ]);
    expect(link('./scripts/check.mjs')).toEqual([{ text: 'check.mjs', style: 'link' }]);
    expect(
      JSON.stringify([
        ...link('file:///Users/alice/.cairn/workspaces/3f6a/probe.mjs'),
        ...link('/Users/alice/.cairn/workspaces/3f6a/deep/probe.mjs'),
      ]),
    ).not.toContain('/Users/');
  });

  it('keeps app routes and web links as anchors', () => {
    expect(inlineSegments('[任务](/app/tasks/3f6a)')).toEqual([
      { text: '任务', style: 'anchor', href: '/app/tasks/3f6a', internal: true },
    ]);
  });

  it('autolinks a bare URL', () => {
    expect(inlineSegments('见 https://example.com/a 页')).toContainEqual({
      text: 'example.com/a',
      style: 'anchor',
      href: 'https://example.com/a',
    });
  });

  it('marks italic and strikethrough runs', () => {
    expect(inlineSegments('*斜体* 和 ~~删除线~~')).toEqual([
      { text: '斜体', em: true },
      { text: ' 和 ' },
      { text: '删除线', del: true },
    ]);
  });

  it('closes emphasis next to CJK punctuation', () => {
    expect(inlineSegments('**「引用」**后面')).toEqual([
      { text: '「引用」', style: 'strong' },
      { text: '后面' },
    ]);
  });

  it('turns a single newline into a line break', () => {
    expect(inlineSegments('早上好\n你当前任务的进展')).toEqual([
      { text: '早上好' },
      { text: '\n', style: 'break' },
      { text: '你当前任务的进展' },
    ]);
  });
});

describe('streaming partial markdown', () => {
  it('an unclosed fence is a code block that grows in place', () => {
    const first = parseChatMarkdown('说明：\n\n```python\nfrom pathlib');
    const later = parseChatMarkdown('说明：\n\n```python\nfrom pathlib import Path\n');
    expect(first.map((b) => b.kind)).toEqual(['para', 'code']);
    expect(later.map((b) => b.kind)).toEqual(['para', 'code']);
    expect(later[1]?.kind === 'code' && later[1].text).toBe('from pathlib import Path');
  });

  it('a table header without its separator stays a paragraph, then becomes a table', () => {
    expect(kinds('| 名称 | 数量 |')).toEqual(['para']);
    expect(kinds('| 名称 | 数量 |\n| --- | ---: |')).toEqual(['table']);
    const [table] = parseChatMarkdown('| 名称 | 数量 |\n| --- | ---: |\n| 苹果 | 3');
    expect(table?.kind === 'table' && table.rows.length).toBe(1);
    expect(table?.kind === 'table' && table.align).toEqual([null, 'right']);
  });
});

describe('reply bubbles', () => {
  it('puts all text blocks of a reply into one bubble and marks blank-line boundaries', () => {
    const groups = chatBubbleGroups('第一段\n\n# 一级标题\n\n## 二级标题\n\n> 引用');
    expect(groups).toHaveLength(1);
    expect(groups[0]?.bubble).toBe(true);
    expect(groups[0]?.blocks.map((b) => b.kind)).toEqual(['para', 'head', 'head', 'quote']);
    expect(groups[0]?.spaced).toEqual([false, true, true, true]);
  });

  it('keeps a paragraph and the list right under it in one bubble', () => {
    const groups = chatBubbleGroups('你当前任务的进展：\n1. 第一项\n2. 第二项');
    expect(groups).toHaveLength(1);
    expect(groups[0]?.blocks.map((b) => b.kind)).toEqual(['para', 'list']);
    expect(groups[0]?.spaced).toEqual([false, false]);
    expect(groups[0]?.source).toBe('你当前任务的进展：\n1. 第一项\n2. 第二项');
  });

  it('keeps consecutive lists in one bubble and marks the blank line', () => {
    const groups = chatBubbleGroups('- 无序一\n- 无序二\n\n1. 有序一\n2. 有序二');
    expect(groups.map((g) => g.blocks.map((b) => b.kind))).toEqual([['list', 'list']]);
    expect(groups[0]?.spaced).toEqual([false, true]);
  });

  it('gives each run of a mixed list its own source, once', () => {
    const plainThenCheck = chatBubbleGroups('- Notes\n- [ ] Deploy');
    expect(plainThenCheck.map((group) => group.source).join('\n')).toBe('- Notes\n- [ ] Deploy');
    const plainThenProgress = chatBubbleGroups('- Notes\n- More\n- [/] Deploy\n- Done');
    expect(plainThenProgress.map((group) => group.source).join('\n')).toBe(
      '- Notes\n- More\n- [/] Deploy\n- Done',
    );
    for (const group of plainThenProgress) {
      expect(group.source.match(/Notes/g)?.length ?? 0).toBeLessThanOrEqual(1);
    }
  });

  it('keeps lists of any shape in the one reply bubble with the prose around them', () => {
    const steps = chatBubbleGroups(
      [
        '按这个项目来理解，接下来 6 步可以这样安排：',
        '',
        ...[1, 2, 3, 4, 5, 6].flatMap((n) => [
          `${n}. **第 ${n} 步的标题**  `,
          `   第 ${n} 步的说明，写清楚要做什么、为什么要做，以及做完以后怎样判断这一步已经完成。`,
          '   这一行是同一步说明的第二行。',
        ]),
        '',
        '一句话总结：先收敛目标和现状，再跑通最小闭环。',
      ].join('\n'),
    );
    expect(steps.map((g) => [g.blocks.map((b) => b.kind), g.bubble])).toEqual([
      [['para', 'list', 'para'], true],
    ]);
    const paragraphs = chatBubbleGroups('要点：\n\n- 第一段\n\n  第一项的补充段落\n- 第二项');
    expect(paragraphs.map((g) => g.bubble)).toEqual([true]);
    const nested = chatBubbleGroups('清单：\n\n- 一\n  - 嵌套项  \n    嵌套项的第二行\n- 二\n\n### 小结\n\n都好了。');
    expect(nested.map((g) => [g.blocks.map((b) => b.kind), g.bubble])).toEqual([
      [['para', 'list', 'head', 'para'], true],
    ]);
    const thenCode = chatBubbleGroups('步骤：\n\n1. **装依赖**  \n   跑下面的命令。\n2. **启动**\n\n```sh\npnpm dev\n```\n\n然后打开页面。');
    expect(thenCode.map((g) => [g.blocks.map((b) => b.kind), g.bubble])).toEqual([
      [['para', 'list'], true],
      [['code'], false],
      [['para'], true],
    ]);
  });

  it('leaves tables, code and attachments outside the bubbles', () => {
    const groups = chatBubbleGroups(
      '前言\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```sh\nls\n```\n\n![图](attachment:team-1/shot.png)\n\n结尾',
    );
    expect(groups.map((g) => [g.blocks[0]?.kind, g.bubble])).toEqual([
      ['para', true],
      ['table', false],
      ['code', false],
      ['attachment', false],
      ['para', true],
    ]);
  });
});

describe('progress checklist items keep everything under them', () => {
  const tasksOf = (text: string) => {
    const tasks = parseChatMarkdown(text).find((block) => block.kind === 'tasks');
    if (tasks?.kind !== 'tasks') throw new Error('no tasks block');
    return tasks.items;
  };
  const textOf = (blocks: ChatBlock[]): string => JSON.stringify(blocks);

  it('keeps nested bullets under a progress item', () => {
    const [deploy] = tasksOf('- [~] Deploy\n  - Run migrations\n  - Restart services');
    expect(deploy?.segments.map((s) => s.text).join('')).toBe('Deploy');
    expect(deploy?.blocks.map((block) => block.kind)).toEqual(['list']);
    expect(textOf(deploy?.blocks ?? [])).toContain('Run migrations');
    expect(textOf(deploy?.blocks ?? [])).toContain('Restart services');
  });

  it('keeps a second paragraph under a progress item', () => {
    const [deploy] = tasksOf('- [~] Deploy\n\n  Waiting on the staging window.');
    expect(textOf(deploy?.blocks ?? [])).toContain('Waiting on the staging window.');
  });

  it('keeps a fenced code block under a progress item', () => {
    const [deploy] = tasksOf('- [/] Deploy\n\n  ```sh\n  pnpm migrate\n  ```');
    expect(deploy?.blocks).toEqual([{ kind: 'code', lang: 'sh', text: 'pnpm migrate' }]);
  });

  it('keeps the children of a sibling item in the same run', () => {
    const items = tasksOf('- [x] Build\n  - Lint passed\n- [~] Deploy');
    expect(items.map((item) => item.state)).toEqual(['done', 'doing']);
    expect(textOf(items[0]?.blocks ?? [])).toContain('Lint passed');
    expect(items[1]?.blocks).toEqual([]);
  });
});

describe('fenced code normalization follows CommonMark fence rules', () => {
  it('does not close a fence on a line with an info string and preserves following table and attachment', () => {
    const md = [
      '```markdown',
      '```ts',
      '| c1 | c2 || --- | --- || x | y |',
      '```',
      '',
      '| 模块 | 状态 || --- | --- || 网关 | 正常 |',
      '![架构图.png](attachment:01960000-0000-7000-8000-000000000001)',
    ].join('\n');
    const blocks = parseChatMarkdown(md);
    expect(blocks.map((block) => block.kind)).toEqual(['code', 'table', 'attachment']);
    expect(blocks[0]).toMatchObject({
      kind: 'code',
      lang: 'markdown',
      text: '```ts\n| c1 | c2 || --- | --- || x | y |',
    });
    const stream = streamingBubbleGroups(md);
    expect(stream.map((group) => group.blocks.map((block) => block.kind))).toEqual([
      ['code'],
      ['table'],
      ['attachment'],
    ]);
  });

  it('does not close a tilde fence on a tilde line with an info string', () => {
    const md = [
      '~~~markdown',
      '~~~ts',
      '| a | b || --- | --- || 1 | 2 |',
      '~~~',
      '',
      '| 列1 | 列2 || --- | --- || 值1 | 值2 |',
    ].join('\n');
    const blocks = parseChatMarkdown(md);
    expect(blocks.map((block) => block.kind)).toEqual(['code', 'table']);
    expect(blocks[0]).toMatchObject({
      kind: 'code',
      lang: 'markdown',
      text: '~~~ts\n| a | b || --- | --- || 1 | 2 |',
    });
  });

  it('does not treat a single-line backtick code span as an opening fence', () => {
    const md = [
      '```inline```',
      '',
      '| 模块 | 状态 || --- | --- || 网关 | 正常 |',
      '![架构图.png](attachment:01960000-0000-7000-8000-000000000001)',
    ].join('\n');
    expect(kinds(md)).toEqual(['para', 'table', 'attachment']);
  });
});
