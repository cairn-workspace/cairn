import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { QuestionReceipt } from '../src/coordinator/question-answered-line.js';
import { QuestionCard } from '../src/coordinator/question-card.js';
import type { ChiefQuestionItem } from '../src/coordinator/question-item.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { stripHtmlTags } from './strip-html-tags.js';

const MARKDOWN_QUESTION =
  '[Fix the flaky test](todo:8gDHUh7VXyUcxh_ZgX29a) can read the repository, but editing `/tmp/dogfood-scratch-repo/test/cli.test.js` fails with EPERM. Can you make it writable?';

function questionItem(status: ChiefQuestionItem['status']): ChiefQuestionItem {
  return {
    kind: 'question',
    id: 'ask-1',
    requestId: 'ask-1',
    status,
    questions: [{ header: 'Workspace access', question: MARKDOWN_QUESTION, options: [] }],
    answers: null,
  };
}

function page(children: ReactNode): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: new QueryClient(),
      children: createElement(MemoryRouter, {
        children: createElement(I18nProvider, { initialLocale: 'zh', children }),
      }),
    }),
  );
}

function plain(markup: string): string {
  return stripHtmlTags(markup);
}

describe('question markdown rendering (dogfood)', () => {
  test('a pending question card renders todo mentions and code, not raw markdown', () => {
    const html = page(
      createElement(QuestionCard, {
        item: questionItem('pending'),
        onAnswer: () => {},
        onCancel: () => {},
      }),
    );
    expect(plain(html)).not.toContain('](todo:');
    expect(html).toContain('data-slot="task-mention"');
    expect(html).toContain('<code');
    expect(plain(html)).not.toContain('`');
  });

  test('an answered receipt renders todo mentions and code, not raw markdown', () => {
    const html = page(createElement(QuestionReceipt, { item: questionItem('answered') }));
    expect(plain(html)).not.toContain('](todo:');
    expect(html).toContain('data-slot="task-mention"');
    expect(html).toContain('<code');
    expect(plain(html)).not.toContain('`');
  });

  test('an in-app link in question text navigates instead of printing raw markdown', () => {
    const item = questionItem('answered');
    item.questions = [
      {
        header: '',
        question: 'you can download it in the [machine panel](/app?pane=machines).',
        options: [],
      },
    ];
    const html = page(createElement(QuestionReceipt, { item }));
    expect(plain(html)).not.toContain(']( /app');
    expect(plain(html)).not.toContain('](/app');
    expect(html).toContain('href="/app?pane=machines"');
    expect(html).toContain('machine panel');
  });

  test('an answered receipt with answers does not nest block markdown inside <p>', () => {
    const item: ChiefQuestionItem = {
      ...questionItem('answered'),
      answers: [{ header: 'Workspace access', choices: ['Yes, make it writable'] }],
    };
    const html = page(createElement(QuestionReceipt, { item }));
    expect(html).toContain('data-variant="answer"');
    expect(html).not.toMatch(/<p\b[^>]*>(?:(?!<\/p>).)*<(?:div|p)\b/s);
  });

  test('a pending question card never embeds attachment images, prototype cards, or mermaid diagrams', () => {
    const item: ChiefQuestionItem = {
      ...questionItem('pending'),
      questions: [
        {
          header: '展示方案',
          question: [
            '先看对比图或点开交互原型，再选展示方式：',
            '',
            '![对比图](attachment:t1/compare.png)',
            '',
            '![交互原型](attachment:t1/proto.html)',
            '',
            '```mermaid',
            'graph TD; A-->B;',
            '```',
          ].join('\n'),
          options: [{ label: '方案 A', description: '推荐方案', recommended: true }],
        },
      ],
    };
    const html = page(
      createElement(QuestionCard, {
        item,
        onAnswer: () => {},
        onCancel: () => {},
      }),
    );
    expect(plain(html)).toContain('先看对比图或点开交互原型，再选展示方式：');
    expect(html).not.toContain('chat-md-attachment');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('data-testid="prototype-entry"');
    expect(html).not.toContain('data-testid="md-code"');
  });

  test('a question receipt never embeds attachment images or prototype cards', () => {
    const item: ChiefQuestionItem = {
      ...questionItem('cancelled'),
      questions: [
        {
          header: '展示方案',
          question: '选哪个？\n\n![对比图](attachment:t1/compare.png)\n\n![原型](attachment:t1/proto.html)',
          options: [],
        },
      ],
    };
    const html = page(createElement(QuestionReceipt, { item }));
    expect(plain(html)).toContain('选哪个？');
    expect(html).not.toContain('chat-md-attachment');
    expect(html).not.toContain('<img');
  });
});
