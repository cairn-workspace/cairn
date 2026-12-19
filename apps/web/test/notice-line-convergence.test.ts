import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { ApprovalHistoryLine } from '../src/coordinator/approval-card.js';
import type { ApprovalCardModel } from '../src/coordinator/approval-card-model.js';
import { QuestionReceipt } from '../src/coordinator/question-answered-line.js';
import type { ChiefQuestionItem } from '../src/coordinator/question-item.js';
import { TakeoverCard } from '../src/coordinator/takeover-card.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { NOW } from './helpers.js';

const APPROVAL_CARD: ApprovalCardModel = {
  kind: 'other',
  title: 'Run pnpm test',
  context: 'Run unit verification in workspace',
  preview: 'pnpm --filter @cairn/web test',
  mono: true,
  note: null,
  details: [{ label: 'command', value: 'pnpm --filter @cairn/web test' }],
};

const ANSWERED_QUESTION: ChiefQuestionItem = {
  kind: 'question',
  id: 'q-1',
  requestId: 'q-1',
  status: 'answered',
  questions: [
    {
      header: 'Mode',
      question: 'Which theme do you prefer?',
      options: [{ label: 'Light' }, { label: 'Dark' }],
    },
  ],
  answers: [{ header: 'Mode', choices: ['Light'] }],
};

function renderInApp(node: ReturnType<typeof createElement>, route = '/app') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: qc,
      children: createElement(MemoryRouter, {
        initialEntries: [route],
        children: createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(MessageScrollerProvider, {
            children: createElement(MessageScroller, { children: node }),
          }),
        }),
      }),
    }),
  );
}

describe('conversation style convergence onto NoticeLine', () => {
  test('settled approval, skipped question receipt, and completed takeover render as NoticeLine separators; an answered question is the owner bubble', () => {
    const approvalHtml = renderInApp(
      createElement(ApprovalHistoryLine, {
        card: APPROVAL_CARD,
        status: '已批准',
        icon: createElement('span', null, '✓'),
      }),
    );
    expect(approvalHtml).toContain('data-slot="marker"');
    expect(approvalHtml).toContain('data-variant="separator"');

    const skippedHtml = renderInApp(
      createElement(QuestionReceipt, { item: { ...ANSWERED_QUESTION, status: 'cancelled', answers: null } }),
    );
    expect(skippedHtml).toContain('data-slot="marker"');
    expect(skippedHtml).toContain('data-variant="separator"');
    expect(skippedHtml).not.toContain('rounded-xl');

    const answeredHtml = renderInApp(createElement(QuestionReceipt, { item: ANSWERED_QUESTION }));
    expect(answeredHtml).not.toContain('data-slot="marker"');
    expect(answeredHtml).toContain('data-side="owner"');

    const handedBackHtml = renderInApp(
      createElement(TakeoverCard, {
        item: {
          kind: 'takeover',
          id: 't-done',
          reason: 'Sign in on GitHub',
          startedAt: NOW - 60_000,
          endedAt: NOW,
          outcome: 'handed-back',
        },
      }),
    );
    expect(handedBackHtml).toContain('data-slot="marker"');
    expect(handedBackHtml).toContain('data-variant="separator"');
    expect(handedBackHtml).not.toContain('data-slot="message-bubble"');

    const waitingHtml = renderInApp(
      createElement(TakeoverCard, {
        item: {
          kind: 'takeover',
          id: 't-wait',
          reason: 'Sign in on GitHub',
          startedAt: NOW,
          endedAt: null,
          outcome: 'waiting',
        },
      }),
    );
    expect(waitingHtml).toContain('rounded-(--radius-card)');
    expect(waitingHtml).toContain('bg-card');
    expect(waitingHtml).toContain('shadow-(--e1)');
    expect(waitingHtml).not.toContain('data-slot="message-bubble"');
  });
});
