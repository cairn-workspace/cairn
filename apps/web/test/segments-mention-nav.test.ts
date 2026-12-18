import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { ChatMarkdown } from '../src/detail/chat-markdown.js';
import { Segments, type TodoGlance, TodoGlanceContext } from '../src/detail/segments.js';
import type { DocSegment } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { stripHtmlTags } from './strip-html-tags.js';

function page(children: ReactNode, glances: ReadonlyMap<string, TodoGlance> | null = null): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: new QueryClient(),
      children: createElement(MemoryRouter, {
        children: createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(TodoGlanceContext.Provider, { value: glances, children }),
        }),
      }),
    }),
  );
}

function render(segments: DocSegment[]): string {
  return page(createElement(Segments, { segments, codeClassName: 'chat-code' }));
}

function plain(markup: string): string {
  return stripHtmlTags(markup).replace(/\s+/g, ' ').trim();
}

function mention(
  kind: NonNullable<DocSegment['mentionKind']>,
  id: string | undefined,
  text = 'scribe',
): DocSegment {
  return id === undefined
    ? { text, style: 'mention', mentionKind: kind }
    : { text, style: 'mention', mentionKind: kind, mentionId: id };
}

describe('segments mention navigation seam (#741)', () => {
  test('F-U1: an agent mention is its name as plain text: no chip, no anchor, with or without an id', () => {
    for (const id of ['a1', undefined]) {
      const markup = render([mention('agent', id)]);
      expect(markup).toBe('<span data-slot="agent-mention">scribe</span>');
    }
  });

  test('F-U3: a todo mention opens its thread in the side chat on the home', () => {
    const markup = render([{ text: '#1', style: 'mention', mentionKind: 'todo', mentionId: 't1' }]);
    expect(markup).toMatch(/<a [^>]*href="\/app\?thread=t1"/);
  });

  test('F-U4: skill/project/machine segments with id stay spans (negative — landing unproven, not in this ticket)', () => {
    for (const kind of ['skill', 'project', 'machine'] as const) {
      const markup = render([mention(kind, 'x1')]);
      expect(markup, kind).not.toContain('<a ');
      expect(markup, kind).toContain(`mention-chip--${kind}`);
    }
  });

  test('F-U5: chip class family keeps accent (mention-chip mention-chip--skill)', () => {
    const markup = render([mention('skill', 's1')]);

    expect(markup).toMatch(/class="[^"]*\bmention-chip\b[^"]*"/);
    expect(markup).toMatch(/class="[^"]*\bmention-chip--skill\b[^"]*"/);
    expect(markup).toContain('text-content-secondary');
  });
});

describe('a Markdown task link names the task by its title (C15)', () => {
  const KNOWN = new Map<string, TodoGlance>([
    ['t7', { phase: 'building', seq: 7, title: 'Export the report as CSV' }],
  ]);

  test('a known task shows its title and state, never its number', () => {
    const markup = page(
      createElement(ChatMarkdown, { text: 'Started [#7](todo:t7) just now.' }),
      KNOWN,
    );
    expect(plain(markup)).toContain('Started Export the report as CSV执行中 just now.');
    expect(plain(markup)).not.toContain('#7');
    expect(markup).toMatch(/<a [^>]*data-phase="building"/);
  });

  test('a task the page does not know reads as a task, with no number', () => {
    for (const glances of [KNOWN, null]) {
      const markup = page(
        createElement(ChatMarkdown, { text: 'See [#9](todo:gone) first.' }),
        glances,
      );
      expect(plain(markup)).toContain('See 任务 first.');
      expect(plain(markup)).not.toContain('#9');
    }
  });

  test('the mention is an unframed word: its state glyph and title, named with its state', () => {
    const markup = page(
      createElement(ChatMarkdown, { text: 'Started [#7](todo:t7) just now.' }),
      KNOWN,
    );
    expect(markup).not.toContain('mention-chip');
    expect(markup).toMatch(/<a [^>]*aria-label="Export the report as CSV，执行中"/);
    expect(markup).toMatch(/<span [^>]*data-glyph="working"/);
  });

  test('the status glyph carries the same status name as its task link', () => {
    const markup = page(
      createElement(ChatMarkdown, { text: 'Waiting for [#7](todo:t7).' }),
      new Map([['t7', { phase: 'done', seq: 7, title: 'Export the report as CSV' }]]),
    );
    expect(markup).toMatch(/<a [^>]*aria-label="Export the report as CSV，已完成"/);
    expect(markup).toMatch(/<span [^>]*data-glyph="done"[^>]*role="img"[^>]*aria-label="已完成"/);
  });

  test('a link label that is not a bare number keeps the words its author chose', () => {
    const markup = page(
      createElement(ChatMarkdown, { text: 'See [the export task](todo:t7).' }),
      KNOWN,
    );
    expect(plain(markup)).toContain('See the export task执行中.');
  });

  test('bolded task links and bolded task numbers still render styled task mentions', () => {
    const boldLink = page(
      createElement(ChatMarkdown, { text: '查看 **[Export the report as CSV](todo:t7)** 进展。' }),
      KNOWN,
    );
    expect(boldLink).toMatch(/<a [^>]*data-slot="task-mention"[^>]*href="\/app\?thread=t7"/);
    expect(boldLink).toMatch(/<span [^>]*data-glyph="working"/);

    const boldNumber = page(
      createElement(ChatMarkdown, { text: '查看 **任务 #7** 进展。' }),
      KNOWN,
    );
    expect(boldNumber).toMatch(/<a [^>]*data-slot="task-mention"[^>]*href="\/app\?thread=t7"/);
  });

  const ESSAY = new Map<string, TodoGlance>([
    ['e6', { phase: 'closed', seq: 6, title: '写一篇 100 字的作文' }],
    ['t7', { phase: 'building', seq: 7, title: 'Export the report as CSV' }],
  ]);

  test('a number the model wrote in prose followed by that task title becomes the title chip', () => {
    const markup = page(
      createElement(ChatMarkdown, {
        text: '已停掉写作文的那个任务（#6 写一篇 100 字的作文），任务还开着。',
        bubbles: true,
      }),
      ESSAY,
    );
    expect(plain(markup)).toBe('已停掉写作文的那个任务写一篇 100 字的作文，任务还开着。');
    expect(markup).toMatch(/<a [^>]*data-phase="closed"[^>]*href="\/app\?thread=e6"/);
  });

  test('a quoted title after the number and 任务 #n both become chips', () => {
    const markup = page(
      createElement(ChatMarkdown, { text: '#7「Export the report as CSV」排在任务 #6 后面' }),
      ESSAY,
    );
    expect(plain(markup)).toBe('Export the report as CSV执行中排在任务 写一篇 100 字的作文 后面');
    expect(markup.match(/data-slot="task-mention"/g)).toHaveLength(2);
  });

  test('English task #n and Task #n references become task mention links', () => {
    const markup = page(
      createElement(ChatMarkdown, { text: 'Check task #7 after Task #6 finishes.' }),
      ESSAY,
    );
    expect(plain(markup)).toBe(
      'Check task Export the report as CSV执行中 after Task 写一篇 100 字的作文 finishes.',
    );
    expect(markup.match(/data-slot="task-mention"/g)).toHaveLength(2);
    expect(markup).toMatch(/<a [^>]*href="\/app\?thread=t7"/);
    expect(markup).toMatch(/<a [^>]*href="\/app\?thread=e6"/);
  });

  test('numbers that are not task references stay literal', () => {
    for (const text of [
      'PR #6 写一篇 100 字的作文',
      'xiechimon/cairn#6 写一篇 100 字的作文',
      'org/task#7 is a repo issue',
      'subtask #7 stays plain',
      '#6 是另一件事',
      '`#6 写一篇 100 字的作文`',
      '任务 #9 不存在',
      'task #99 does not exist',
    ]) {
      const markup = page(createElement(ChatMarkdown, { text }), ESSAY);
      expect(markup, text).not.toContain('task-mention');
    }
  });

  test('quoted or bold exact task titles in prose link straight to that task', () => {
    const glances = new Map<string, TodoGlance>([
      ['t-fix', { phase: 'building', phaseAt: 200, seq: 12, title: '排查并修复登录弹窗闪烁' }],
      ['t-short', { phase: 'building', phaseAt: 100, seq: 13, title: '测试' }],
      ['t-ci', { phase: 'building', phaseAt: 100, seq: 15, title: 'CI' }],
      ['t-internal', { phase: 'building', phaseAt: 300, seq: 14, title: '内部研究卡顿', internal: true }],
    ]);

    for (const text of [
      '已派发「排查并修复登录弹窗闪烁」，正在排查。',
      '已派发“排查并修复登录弹窗闪烁”，正在排查。',
      '已派发"排查并修复登录弹窗闪烁"，正在排查。',
      '已派发《排查并修复登录弹窗闪烁》，正在排查。',
      '已派发 **排查并修复登录弹窗闪烁**，正在排查。',
      '已派发 **「排查并修复登录弹窗闪烁」**，正在排查。',
      '已派发 **任务 #12**，正在排查。',
    ]) {
      const markup = page(createElement(ChatMarkdown, { text }), glances);
      expect(markup, text).toContain('data-slot="task-mention"');
      expect(markup, text).toMatch(/<a [^>]*href="\/app\?thread=t-fix"/);
    }

    for (const text of [
      '未加引号的 排查并修复登录弹窗闪烁 不强行替换。',
      '短中文词「测试」和 **测试** 不自动关联。',
      '短英文词 "CI" 和 **CI** 不自动关联。',
      '内部任务「内部研究卡顿」不自动关联。',
      '「不存在的任务标题」保持纯文本。',
    ]) {
      const markup = page(createElement(ChatMarkdown, { text }), glances);
      expect(markup, text).not.toContain('task-mention');
    }
  });

  test('duplicate task titles resolve to the most recently active task', () => {
    const glances = new Map<string, TodoGlance>([
      ['t-old', { phase: 'failed', phaseAt: 100, seq: 1, title: '排查并修复' }],
      ['t-new', { phase: 'building', phaseAt: 500, seq: 2, title: '排查并修复' }],
    ]);
    const markup = page(createElement(ChatMarkdown, { text: '正在处理「排查并修复」。' }), glances);
    expect(markup).toMatch(/<a [^>]*href="\/app\?thread=t-new"/);
    expect(markup).toMatch(/<a [^>]*data-phase="building"/);
  });

  test('internal markdown links targeting a task thread or task pane render as task mentions', () => {
    for (const text of [
      '查看 [排查并修复](/app?thread=t7) 的进度。',
      '查看 [排查并修复](/app?pane=tasks&task=t7) 的进度。',
    ]) {
      const markup = page(createElement(ChatMarkdown, { text }), KNOWN);
      expect(markup, text).toContain('data-slot="task-mention"');
      expect(markup, text).toMatch(/<a [^>]*href="\/app\?thread=t7"/);
      expect(plain(markup)).toContain('查看 排查并修复执行中 的进度。');
    }

    for (const text of [
      '打开 [报告](/app?thread=t7&artifact=report.html)。',
      '查看 [执行机](/app?pane=machines&thread=t7)。',
      '查看 [改动](/app?thread=t7&view=changes)。',
    ]) {
      const markup = page(createElement(ChatMarkdown, { text }), KNOWN);
      expect(markup, text).not.toContain('data-slot="task-mention"');
      expect(markup, text).toContain('<a ');
    }
  });

  test('trailing punctuation binds to the preceding task mention cluster so commas never strand at line start', () => {
    const linkWithComma = page(
      createElement(ChatMarkdown, {
        text: '已新开任务 [排查并修复发消息时界面一闪一闪的状态问题](todo:t7)，排查并处理发消息时的闪烁问题。',
      }),
      KNOWN,
    );
    expect(plain(linkWithComma)).toBe(
      '已新开任务 排查并修复发消息时界面一闪一闪的状态问题执行中，排查并处理发消息时的闪烁问题。',
    );
    expect(linkWithComma).toMatch(
      /<span[^>]*data-slot="task-mention-cluster"[^>]*>.*?data-slot="task-mention".*?<span[^>]*>，<\/span><\/span>/s,
    );

    const refWithComma = page(
      createElement(ChatMarkdown, { text: '查看 任务 #7，稍后汇报。' }),
      KNOWN,
    );
    expect(plain(refWithComma)).toBe('查看 任务 Export the report as CSV执行中，稍后汇报。');
    expect(refWithComma).toMatch(
      /<span[^>]*data-slot="task-mention-cluster"[^>]*>.*?data-slot="task-mention".*?<span[^>]*>，<\/span><\/span>/s,
    );

    const spaced = page(
      createElement(ChatMarkdown, {
        text: '已新开任务 [Export the report as CSV](todo:t7) 稍后汇报。',
      }),
      KNOWN,
    );
    expect(spaced).not.toContain('data-slot="task-mention-cluster"');
  });

  test('bare todo:<id> tokens in prose render as task mention chips while preserving inline code, fences, and adjacent schemes', () => {
    const opaqueId = 'WsGWbL4zXMM99uxLmfCvj';
    const glances = new Map<string, TodoGlance>([
      [opaqueId, { phase: 'building', seq: 18, title: '排查派发过程图标不一致' }],
      ['t-internal', { phase: 'building', seq: 19, title: '内部研究任务', internal: true }],
    ]);

    const linked = page(
      createElement(ChatMarkdown, {
        text: `主修复已由 todo:${opaqueId} 同步排查。`,
      }),
      glances,
    );
    expect(linked).toMatch(/<a [^>]*data-slot="task-mention"[^>]*href="\/app\?thread=WsGWbL4zXMM99uxLmfCvj"/);
    expect(linked).toMatch(/<span [^>]*data-glyph="working"/);
    expect(plain(linked)).toBe('主修复已由 排查派发过程图标不一致执行中 同步排查。');

    const withPunct = page(
      createElement(ChatMarkdown, { text: `见 todo:${opaqueId}。` }),
      glances,
    );
    expect(withPunct).toMatch(
      /<span[^>]*data-slot="task-mention-cluster"[^>]*>.*?data-slot="task-mention".*?<span[^>]*>。<\/span><\/span>/s,
    );

    const boldBare = page(
      createElement(ChatMarkdown, { text: `由 **todo:${opaqueId}** 负责` }),
      glances,
    );
    expect(boldBare).toMatch(/<a [^>]*data-slot="task-mention"[^>]*href="\/app\?thread=WsGWbL4zXMM99uxLmfCvj"/);

    for (const gl of [null, new Map<string, TodoGlance>()]) {
      const unknownOpaque = page(
        createElement(ChatMarkdown, { text: `主修复已由 todo:${opaqueId} 同步排查。` }),
        gl,
      );
      expect(unknownOpaque).toMatch(
        /<a [^>]*data-slot="task-mention"[^>]*href="\/app\?thread=WsGWbL4zXMM99uxLmfCvj"/,
      );
      expect(plain(unknownOpaque)).toBe('主修复已由 任务 同步排查。');
    }

    const negativeCases = [
      `\`todo:${opaqueId}\``,
      `\`\`\`\ntodo:${opaqueId}\n\`\`\``,
      `todos:${opaqueId}`,
      `my-todo:${opaqueId}`,
      `https://example.com/todo:${opaqueId}`,
      'todo:',
      'todo:done',
      'todo:t-internal',
    ];
    for (const text of negativeCases) {
      const markup = page(createElement(ChatMarkdown, { text }), glances);
      expect(markup, text).not.toContain('data-slot="task-mention"');
    }
  });
});
