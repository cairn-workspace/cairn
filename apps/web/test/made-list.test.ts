import type { ArtifactListEntry } from '@cairn/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { createProductQueryClient } from '../src/api/provider.js';
import * as madeList from '../src/board/made-list.js';
import { QuestionCard } from '../src/coordinator/question-card.js';
import type { ChiefQuestionItem } from '../src/coordinator/question-item.js';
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

const entry: ArtifactListEntry = {
  scopeKey: 'todo-made-1',
  fileName: 'very-long-quarterly-architecture-benchmark-report-final-v2.pdf',
  kind: 'pdf',
  attachmentId: 'att-1',
  sizeBytes: 2048,
  versionCount: 1,
  updatedAt: Date.now(),
  projectId: 'project-1',
  archived: false,
  source: { type: 'task', todoId: 'todo-made-1', title: '读 README.md 第一行并原样回报' },
};

describe('MadeRow and QuestionCard polish (Slice 2)', () => {
  test('MadeRow middle-truncates a long file name, keeps it whole as the tooltip, marks fresh rows and leaves the meta text whole', () => {
    const html = page(
      createElement(madeList.MadeRow, {
        entry,
        meta: '刚刚 · cairn',
        fresh: true,
        onOpen: () => {},
      }),
    );
    expect(html).toContain('data-fresh="true"');
    expect(html).toContain('data-testid="made-row-fresh-dot"');
    expect(html).toContain('title="very-long-quarterly-architecture-benchmark-report-final-v2.pdf"');
    expect(html).toMatch(/>very-long-quarter[^<]*…[^<]*\.pdf</);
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
