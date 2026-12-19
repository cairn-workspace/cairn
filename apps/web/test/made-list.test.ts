import { QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { createProductQueryClient } from '../src/api/provider.js';
import * as madeList from '../src/board/made-list.js';
import { QuestionCard } from '../src/coordinator/question-card.js';
import type { ChiefQuestionItem } from '../src/coordinator/question-item.js';
import type { TodoRecord } from '../src/types/records.js';
import { I18nProvider } from '../src/i18n/provider.js';

function page(children: ReactNode): string {
  const client = createProductQueryClient();
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(I18nProvider, { initialLocale: 'zh', children }),
    ),
  );
}

function madeTodo(over: Partial<TodoRecord> = {}): TodoRecord {
  return {
    id: 'todo-made-1',
    teamId: 'team-1',
    projectId: 'project-1',
    title: '读 README.md 第一行并原样回报',
    spec: '',
    phase: 'done',
    phaseAt: Date.now(),
    seqNum: 1,
    orderIndex: 0,
    assignment: null,
    agent: null,
    latestBuildId: null,
    lastRunAt: Date.now(),
    hasChanges: false,
    hasPlan: false,
    buildHistory: [],
    sourceTodo: null,
    output: 'info',
    madeKind: 'document',
    v: 1,
    ...over,
  };
}

describe('MadeRow and QuestionCard polish (Slice 2)', () => {
  test('formatMadeTitle middle-truncates long filenames while leaving prose titles intact', () => {
    const formatTitle = (madeList as Record<string, unknown>).formatMadeTitle as
      | ((title: string, maxChars?: number) => string)
      | undefined;
    expect(typeof formatTitle).toBe('function');

    const longPdf = 'very-long-quarterly-architecture-benchmark-report-final-v2.pdf';
    const longMd = 'very-long-quarterly-architecture-benchmark-report-final-v2.md';
    expect(formatTitle!(longPdf)).not.toBe(formatTitle!(longMd));
    expect(formatTitle!(longPdf).endsWith('.pdf')).toBe(true);
    expect(formatTitle!(longMd).endsWith('.md')).toBe(true);
    expect(formatTitle!(longPdf)).toContain('…');

    const prose = '读 README.md 第一行并原样回报并给出完整解释与测试结果确认';
    expect(formatTitle!(prose)).toBe(prose);
  });

  test('MadeRow keeps the full title as its tooltip, marks fresh rows and leaves the meta text whole', () => {
    const html = page(
      createElement(madeList.MadeRow, {
        todo: madeTodo({ title: 'very-long-quarterly-architecture-benchmark-report-final-v2.pdf' }),
        meta: '刚刚 · cairn',
        fresh: true,
        onOpen: () => {},
      }),
    );
    expect(html).toContain('data-fresh="true"');
    expect(html).toContain('data-testid="made-row-fresh-dot"');
    expect(html).toContain('title="very-long-quarterly-architecture-benchmark-report-final-v2.pdf"');
    expect(html).toContain('data-file-type="pdf"');
    expect(html).toContain('>刚刚 · cairn</span>');
  });

  test('QuestionCard heading uses sans card-title voice instead of font-reply', () => {
    const item: ChiefQuestionItem = {
      kind: 'question',
      id: 'q1',
      requestId: 'q1',
      status: 'pending',
      questions: [
        {
          header: 'Order',
          question: 'Which option should we pick?',
          options: [{ label: 'Option A', recommended: true }, { label: 'Option B' }],
        },
      ],
      answers: null,
    };
    const html = page(
      createElement(QuestionCard, {
        item,
        onAnswer: () => {},
        onCancel: () => {},
      }),
    );
    expect(html).not.toContain('font-reply');
    expect(html).toContain('text-body');
  });
});
