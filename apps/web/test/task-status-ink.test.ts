import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { threadCopy } from '../src/board/thread-copy.js';
import { TaskTile, taskStatusInk } from '../src/detail/segments.js';
import type { TodoRecord } from '../src/fixtures/records.js';

function todo(over: Partial<TodoRecord>): TodoRecord {
  return { id: 't-wait', phase: 'needs_input', ...over } as TodoRecord;
}

describe('waiting status ink uses amber V5 tokens', () => {
  test('taskStatusInk returns text-tint-wait-ink for waiting phases', () => {
    expect(taskStatusInk('needs_input')).toBe('text-tint-wait-ink');
    expect(taskStatusInk('confirm')).toBe('text-tint-wait-ink');
    expect(taskStatusInk('waiting_merge')).toBe('text-tint-wait-ink');
  });

  test('TaskTile uses bg-tint-wait and never the retired --task-wait- token', () => {
    const html = renderToStaticMarkup(createElement(TaskTile, { phase: 'needs_input' }));
    expect(html).toContain('bg-tint-wait');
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
