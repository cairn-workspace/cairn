import { AGENT_ASK_CLOSED_BY_MESSAGE_REASON } from '@cairn/shared';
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

function page(children: ReactNode, locale: 'zh' | 'en' = 'zh'): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: new QueryClient(),
      children: createElement(MemoryRouter, {
        children: createElement(I18nProvider, { initialLocale: locale, children }),
      }),
    }),
  );
}

const text = (html: string) => stripHtmlTags(html);

function ask(over: Partial<ChiefQuestionItem['questions'][number]> = {}): ChiefQuestionItem {
  return {
    kind: 'question',
    id: 'q1',
    requestId: 'q1',
    status: 'pending',
    questions: [
      {
        header: 'Order',
        question: 'Which order should the export columns use?',
        options: [
          { label: 'Board order', description: 'Same as the columns on screen' },
          { label: 'Alphabetical', description: 'Easier to scan', recommended: true },
        ],
        ...over,
      },
    ],
    answers: null,
  };
}

const card = (
  item: ChiefQuestionItem,
  extra: Partial<Parameters<typeof QuestionCard>[0]> = {},
) =>
  page(
    createElement(QuestionCard, {
      item,
      onAnswer: () => {},
      onCancel: () => {},
      ...extra,
    }),
  );

describe('a question card in the conversation', () => {
  test('shows every option with its description, the recommended one first and tagged, none picked', () => {
    const html = card(ask());
    const first = html.lastIndexOf('<', html.indexOf('data-testid="chief-question-option-0-0"'));
    expect(text(html.slice(first))).toMatch(/^1Alphabetical推荐Easier to scan2Board orderSame as the columns on screen/);
    expect(html.match(/data-testid="chief-question-recommended"/g)).toHaveLength(1);
    expect(html).not.toContain('aria-pressed="true"');
  });

  test('multi-select rows are checkboxes with a count, Skip and a disabled submit', () => {
    const html = card(ask({ multiSelect: true }));
    expect(html.match(/data-slot="dock-check"/g)).toHaveLength(3);
    expect(html).not.toContain('aria-pressed="true"');
    expect(text(html)).toContain('已选 0 个');
    expect(html).toContain('data-testid="chief-question-skip"');
    expect(html).toMatch(/data-testid="chief-question-submit"[^>]*disabled=""|disabled=""[^>]*data-testid="chief-question-submit"/);
  });

  test('offers an Other input and Skip, and no collapse button', () => {
    const html = card(ask());
    expect(html).toContain('data-testid="chief-question-other-0"');
    expect(html).toContain('data-testid="chief-question-skip"');
    expect(html).not.toContain('chief-question-minimize');
  });

  test('approval requests never promote or badge a recommended option', () => {
    const approval: ChiefQuestionItem = {
      kind: 'question',
      id: 'approval-email-1',
      requestId: 'approval-email-1',
      status: 'pending',
      questions: [
        {
          header: '审批',
          question:
            '对外发送：mail.send\n收件人：lena@example.com\n正文：你好\n\n只会按上面的内容发出，发出后无法收回。',
          options: [
            { label: '不发' },
            { label: '发送', recommended: true },
          ],
        },
      ],
      answers: null,
    };
    const html = card(approval);
    expect(html).not.toContain('chief-question-recommended');
    const firstOptIdx = html.indexOf('data-testid="chief-question-option-0-0"');
    const firstOptStart = html.indexOf('>', firstOptIdx) + 1;
    const firstOptEnd = html.indexOf('</button>', firstOptStart);
    const secondOptIdx = html.indexOf('data-testid="chief-question-option-0-1"');
    expect(firstOptIdx).toBeGreaterThan(-1);
    expect(secondOptIdx).toBeGreaterThan(-1);
    expect(text(html.slice(firstOptStart, firstOptEnd))).toBe('不发');
  });

  test('renders image upload button and hidden image file input when onAttach is provided, never on approval cards', () => {
    const withAttach = card(ask(), { onAttach: async () => [] });
    expect(withAttach).toContain('data-testid="chief-question-attach"');
    expect(withAttach).toContain('data-testid="chief-question-file-input"');

    const approval: ChiefQuestionItem = {
      kind: 'question',
      id: 'approval-email-2',
      requestId: 'approval-email-2',
      status: 'pending',
      questions: [
        {
          header: '审批',
          question: '对外发送：mail.send\n收件人：lena@example.com\n正文：你好',
          options: [{ label: '发送' }, { label: '不发' }],
        },
      ],
      answers: null,
    };
    const approvalHtml = card(approval, { onAttach: async () => [] });
    expect(approvalHtml).not.toContain('chief-question-attach');
    expect(approvalHtml).not.toContain('chief-question-file-input');
  });
});

describe('an answered question leaves one receipt', () => {
  test('the answer is the owner bubble under its short header, multi answers joined', () => {
    const html = page(
      createElement(QuestionReceipt, {
        item: { ...ask(), status: 'answered', answers: [{ header: 'Order', choices: ['Alphabetical', 'by date'] }] },
      }),
    );
    const plain = text(html);
    expect(plain).toContain('Order');
    expect(plain).toContain('查看原题');
    expect(plain).toContain('Alphabetical、by date');
    expect(plain).not.toContain('回答 ·');
    const bubble = html.match(/<div[^>]*data-slot="message-bubble"[^>]*>/)?.[0] ?? '';
    expect(bubble).toContain('data-side="owner"');
  });

  test('a card cancelled after the owner answered keeps the answers it recorded', () => {
    const html = page(
      createElement(QuestionReceipt, {
        item: {
          ...ask(),
          status: 'cancelled',
          cancelReason: '回合已结束',
          answers: [{ header: 'Order', choices: ['Alphabetical'] }],
        },
      }),
    );
    const copy = text(html);
    expect(copy).toContain('Alphabetical');
    expect(copy).not.toContain('已跳过');
  });

  test('a skipped question says so', () => {
    const html = page(createElement(QuestionReceipt, { item: { ...ask(), status: 'cancelled' } }));
    expect(text(html)).toContain('已跳过');
  });

  test('a question closed because the task or turn ended does not claim the owner skipped it', () => {
    const taskEnded = page(
      createElement(QuestionReceipt, {
        item: { ...ask(), status: 'cancelled', cancelReason: '任务已结束' },
      }),
    );
    expect(text(taskEnded)).toContain('任务已结束');
    expect(text(taskEnded)).not.toContain('已跳过');

    const turnEnded = page(
      createElement(QuestionReceipt, {
        item: { ...ask(), status: 'cancelled', cancelReason: '回合已结束' },
      }),
    );
    expect(text(turnEnded)).toContain('回合已结束');
    expect(text(turnEnded)).not.toContain('已跳过');
  });

  test('a question closed because the owner sent another message says 因新消息关闭 with a Ban icon, never 已在对话里回复', () => {
    for (const item of [
      { ...ask(), status: 'cancelled' as const, cancelKind: 'superseded_by_message' as const },
      { ...ask(), status: 'cancelled' as const, cancelReason: AGENT_ASK_CLOSED_BY_MESSAGE_REASON },
    ]) {
      const html = page(createElement(QuestionReceipt, { item }));
      const plain = text(html);
      expect(plain).toContain('因新消息关闭');
      expect(plain).not.toContain('已在对话里回复');
      expect(plain).not.toContain('已在对话中回复');
      expect(html).toContain('data-cancel-kind="superseded_by_message"');
      expect(html).toContain('lucide-ban');
      expect(html).not.toContain('lucide-circle-check');

      const enHtml = page(createElement(QuestionReceipt, { item }), 'en');
      const enPlain = text(enHtml);
      expect(enPlain).toContain('Closed by new message');
      expect(enPlain).not.toContain('Replied in chat');
    }

    const explicitSkip = page(
      createElement(QuestionReceipt, {
        item: {
          ...ask(),
          status: 'cancelled',
          cancelKind: 'skipped',
          cancelReason: AGENT_ASK_CLOSED_BY_MESSAGE_REASON,
        },
      }),
    );
    expect(text(explicitSkip)).toContain('已跳过');
    expect(text(explicitSkip)).not.toContain('因新消息关闭');
  });

  test('an image-only answered question renders an owner receipt with attachments instead of 已跳过', () => {
    const html = page(
      createElement(QuestionReceipt, {
        item: {
          ...ask(),
          status: 'answered',
          answers: [
            {
              header: 'Order',
              choices: [],
              attachments: ['![board.png](attachment:t1/board1.png)'],
            },
          ],
        },
      }),
    );
    expect(text(html)).toContain('Order');
    expect(text(html)).not.toContain('已跳过');
    expect(html).toContain('data-variant="answer"');
    expect(html).toContain('data-testid="question-receipt-attachments"');
    expect(html).toContain('board.png');
  });
});
