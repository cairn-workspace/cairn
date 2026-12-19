import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { mapChiefStream, type MessageRow } from '../src/api/mappers.js';
import { ChiefStreamRow } from '../src/coordinator/chief-message-rows.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';

function render(children: ReactNode): string {
  return renderToStaticMarkup(
    createElement(MemoryRouter, {
      children: createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MessageScrollerProvider, {
          children: createElement(MessageScroller, { children }),
        }),
      }),
    }),
  );
}

function row(id: string, role: MessageRow['role'], content: unknown): MessageRow {
  return { id, role, content, createdAt: 100 };
}

describe('Coordinator fallback model labels', () => {
  test('switch and restore notes use the shared human model label', () => {
    const items = mapChiefStream([
      row('fallback', 'system', JSON.stringify({
        kind: 'chief_model_fallback',
        from: 'devin/swe-2-1-medium',
        to: 'opencode-go/hungerg-free',
        stepId: 'step-1',
        reason: 'capacity',
        announced: true,
      })),
      row('assistant', 'assistant', 'Done.'),
      row('restored', 'system', JSON.stringify({
        kind: 'chief_model_restored',
        model: 'devin/swe-2-1-medium',
        stepId: 'step-1',
      })),
    ]);
    expect(items.filter((item) => item.kind === 'note').map((item) => item.vars)).toEqual([
      { from: 'SWE-2.1', to: 'hungerg-free' },
      { model: 'SWE-2.1' },
    ]);
    expect(items.find((item) => item.kind === 'robot')).toMatchObject({
      fallbackModel: 'opencode-go/hungerg-free',
    });
  });

  test('a stored fallback reply note shows the human model name', () => {
    const reply = render(createElement(ChiefStreamRow, {
      item: {
        kind: 'robot',
        markdown: 'Done.',
        seconds: '',
        fallbackModel: 'devin/swe-2-1-medium',
      },
    }));
    expect(reply).toContain('由备用模型 SWE-2.1 回答');
    expect(reply).not.toContain('devin/swe-2-1-medium');
  });
});
