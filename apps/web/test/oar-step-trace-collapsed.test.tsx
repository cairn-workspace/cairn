import type { StreamRecord } from '@cairn/shared';
import { act, createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { displayItemOfStreamRecord } from '../src/oar/stream-model.js';
import { OarStreamView } from '../src/oar/stream-view.js';
import { descendants, type ElementNode, installDom, TestEvent } from './mini-dom.js';

function step(kind: StreamRecord['kind'], payload: unknown, globalSeq: number) {
  return displayItemOfStreamRecord({
    sessionId: 'session-1',
    runEpoch: 1,
    oarSeq: globalSeq,
    at: globalSeq * 100,
    globalSeq,
    kind,
    payload,
  });
}

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

const byTestId = (host: ElementNode, testId: string) =>
  descendants(host).filter((node) => node.getAttribute('data-testid') === testId);

describe('a task step trace', () => {
  test('starts collapsed, opening it shows each step still collapsed, and a step opens to its input and output', async () => {
    const { host } = installDom();
    vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible' }));
    root = createRoot(host as unknown as HTMLElement);
    await act(async () => {
      root?.render(
        createElement(MemoryRouter, {
          children: createElement(I18nProvider, {
            initialLocale: 'zh',
            children: createElement(TooltipProvider, {
              children: createElement(OarStreamView, {
                displayMode: 'worker',
                items: [
                  step('thinking', { delta: { text: '先看目录' } }, 1),
                  step(
                    'tool',
                    {
                      name: 'write',
                      input: { path: 'hello.txt' },
                      output: { content: '已写入' },
                      durationMs: 1200,
                      endedAt: 300,
                    },
                    2,
                  ),
                  step('tool', { name: 'bash', input: { command: 'cat hello.txt' } }, 3),
                ],
              }),
            }),
          }),
        }),
      );
    });

    const toggle = byTestId(host, 'oar-stream-steps-toggle')[0];
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(byTestId(host, 'oar-stream-tool')).toHaveLength(0);

    await act(async () => {
      flushSync(() => toggle?.dispatchEvent(new TestEvent('click')));
    });

    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    const tools = byTestId(host, 'oar-stream-tool-toggle');
    expect(tools).toHaveLength(2);
    for (const tool of tools) expect(tool.getAttribute('aria-expanded')).toBe('false');
    expect(byTestId(host, 'oar-stream-tool-input')).toHaveLength(0);
    const thinking = descendants(host).filter((node) =>
      (node.getAttribute('aria-label') ?? '').endsWith('思考'),
    );
    expect(thinking.map((node) => node.getAttribute('aria-label'))).toEqual(['展开思考']);

    await act(async () => {
      flushSync(() => tools[0]?.dispatchEvent(new TestEvent('click')));
    });
    expect(tools[0]?.getAttribute('aria-expanded')).toBe('true');
    expect(byTestId(host, 'oar-stream-tool-input')[0]?.textContent).toContain('hello.txt');
    expect(byTestId(host, 'oar-stream-tool-duration')[0]?.textContent).toContain('1.2s');
    expect(byTestId(host, 'oar-stream-item-meta')).toHaveLength(0);
    expect(byTestId(host, 'oar-stream-tool-payload')).toHaveLength(0);
    expect(host.textContent).not.toContain('globalSeq');
  });
});
