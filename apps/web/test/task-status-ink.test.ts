import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { threadCopy } from '../src/board/thread-copy.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { TaskWord, TodoGlanceContext, taskStatusInk } from '../src/detail/segments.js';
import type { TodoRecord } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';

function todo(over: Partial<TodoRecord>): TodoRecord {
  return { id: 't-wait', phase: 'needs_input', ...over } as TodoRecord;
}

describe('waiting status ink uses amber V5 tokens', () => {
  test('taskStatusInk returns the waiting ink for waiting phases', () => {
    expect(taskStatusInk('needs_input')).toBe('text-(--waiting-ink)');
    expect(taskStatusInk('confirm')).toBe('text-(--waiting-ink)');
    expect(taskStatusInk('waiting_merge')).toBe('text-(--waiting-ink)');
  });

  test('TaskWord uses the waiting ink and never the retired --task-wait- token', () => {
    const glances = new Map([['t-wait', { phase: 'needs_input' as const, title: 'Wait check' }]]);
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(
        MemoryRouter,
        null,
        createElement(
          I18nProvider,
          null,
          createElement(
            TooltipProvider,
            null,
            createElement(
              TodoGlanceContext.Provider,
              { value: glances },
              createElement(TaskWord, {
                todoId: 't-wait',
                label: 'Wait check',
                href: '/app?thread=t-wait',
              }),
            ),
          ),
        ),
      ),
      ),
    );
    expect(html).toContain('text-(--waiting-ink)');
    expect(html).not.toContain('--task-wait-');
  });

  test('threadCopy reasons carry no trailing periods', () => {
    const samples: TodoRecord[] = [
      todo({ phase: 'needs_input' }),
      todo({ phase: 'confirm' }),
      todo({ phase: 'waiting_merge' }),
      todo({ phase: 'waiting_merge', ship: { state: 'failed', reason: 'push rejected', at: 1 } }),
      todo({ phase: 'building' }),
      todo({ phase: 'queued', section: 'working' }),
      todo({ phase: 'queued', section: 'up_next' }),
      todo({ phase: 'failed' }),
      todo({ phase: 'done' }),
      todo({ phase: 'stopped' }),
      todo({ phase: 'closed' }),
      todo({ phase: 'todo' }),
      todo({
        phase: 'building',
        quotaWait: {
          providerId: 'p',
          label: 'Stub Gateway',
          modelId: null,
          kind: 'quota',
          retryAfterMs: null,
          probeAt: 0,
        },
      }),
    ];
    for (const sample of samples) {
      expect(threadCopy(sample).reason).not.toMatch(/。$/);
    }
  });
});
