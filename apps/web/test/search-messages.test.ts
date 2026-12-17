import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ComponentProps, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { useSearchResults } from '../src/api/hooks.js';
import {
  MAX_MESSAGE_JUMP_PAGES,
  memoryHitHref,
  messageHitHref,
  messageJumpStep,
  questionHitHref,
} from '../src/board/message-jump.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { SearchPanel } from '../src/overlay/search-panel.js';

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({ live: false, teamId: 'team-1', userName: 'Owner' }),
}));

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DIALOG_FACE: 'dialog-face',
  DialogShell: ({ open, children }: { open?: boolean; children: ReactNode }) =>
    open ? createElement('div', { 'data-mock-dialog': '' }, children) : null,
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderSearchPanel(props: Partial<ComponentProps<typeof SearchPanel>>): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: qc,
      children: createElement(MemoryRouter, {
        children: createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(SearchPanel, {
            fixture: { todos: [], now: 0 },
            open: true,
            query: '',
            onClose: () => {},
            onQuery: () => {},
            ...props,
          }),
        }),
      }),
    }),
  );
}

describe('SearchPanel chat message hits', () => {
  test('renders matching message rows with channel badge when serverQueryText matches query', () => {
    const html = renderSearchPanel({
      query: '再加',
      serverQueryText: '再加',
      server: {
        todos: [],
        projects: [],
        messages: [
          {
            id: 'm1',
            threadId: 'ct-x',
            projectId: 'p-x',
            projectName: 'X',
            role: 'user',
            snippet: '第二条：再加2呢',
            createdAt: 1_750_000_000_000,
          },
          {
            id: 'm2',
            threadId: 'ct-coord',
            projectId: null,
            projectName: null,
            role: 'assistant',
            snippet: 'Coordinator 里也提到再加一次',
            createdAt: 1_750_000_000_100,
          },
        ],
      },
    });
    expect(html).toContain('data-row-kind="message"');
    expect(html).toContain('第二条：再加2呢');
    expect(html).toContain('X');
    expect(html).toContain('Coordinator');
    expect(html).not.toContain('没有与“再加”匹配的结果');
  });

  test('hides stale server messages when serverQueryText lags behind query or when search failed', () => {
    const staleHtml = renderSearchPanel({
      query: '1+1',
      serverQueryText: '再加',
      server: {
        todos: [],
        projects: [],
        messages: [
          {
            id: 'm1',
            threadId: 'ct-x',
            projectId: 'p-x',
            projectName: 'X',
            role: 'user',
            snippet: '第二条：再加2呢',
            createdAt: 1_750_000_000_000,
          },
        ],
      },
    });
    expect(staleHtml).not.toContain('data-row-kind="message"');
    expect(staleHtml).not.toContain('第二条：再加2呢');

    const errorHtml = renderSearchPanel({
      query: '再加',
      serverQueryText: '再加',
      serverQuery: { isError: true, isFetching: false, refetch: () => {} },
      server: {
        todos: [],
        projects: [],
        messages: [
          {
            id: 'm1',
            threadId: 'ct-x',
            projectId: 'p-x',
            projectName: 'X',
            role: 'user',
            snippet: '第二条：再加2呢',
            createdAt: 1_750_000_000_000,
          },
        ],
      },
    });
    expect(errorHtml).toContain('data-testid="search-error"');
    expect(errorHtml).not.toContain('data-row-kind="message"');
  });
});

describe('useSearchResults teamId isolation', () => {
  test('isolates cached search hits by teamId in a shared QueryClient', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['search', 'team-a', '再加'], {
      todos: [],
      projects: [],
      messages: [
        {
          id: 'm-a',
          threadId: 'ct-a',
          projectId: null,
          projectName: null,
          role: 'user',
          snippet: 'team-a 再加',
          createdAt: 100,
        },
      ],
    });
    let capturedA: ReturnType<typeof useSearchResults> | undefined;
    let capturedB: ReturnType<typeof useSearchResults> | undefined;
    function Probe() {
      capturedA = useSearchResults('再加', false, 'team-a');
      capturedB = useSearchResults('再加', false, 'team-b');
      return null;
    }
    renderToStaticMarkup(
      createElement(QueryClientProvider, { client: qc, children: createElement(Probe) }),
    );
    expect(capturedA?.data?.messages?.map((m) => m.id)).toEqual(['m-a']);
    expect(capturedA?.settledQuery).toBe('再加');
    expect(capturedB?.data).toBeUndefined();
    expect(capturedB?.settledQuery).toBeUndefined();
  });
});

describe('messageHitHref & messageJumpStep', () => {
  test('builds Coordinator and project hrefs while preserving scenario and clearing obstructing params', () => {
    expect(
      messageHitHref(
        { id: 'm1', threadId: 'ct-x', projectId: 'p-x' },
        '?scenario=01&thread=t1&pane=tasks&artifact=a1',
      ),
    ).toBe('/app?scenario=01&project=p-x&chat=1&msg=m1');

    expect(
      messageHitHref({ id: 'm2', threadId: 'ct-coord', projectId: null }, '?thread=t1&pane=made'),
    ).toBe('/app?chief=ct-coord&msg=m2');
  });

  test('a message hit keeps a docked side panel open when asked to, so the column does not reflow under it', () => {
    expect(
      messageHitHref({ id: 'm3', threadId: 'ct-x', projectId: 'p-x' }, '?pane=tasks&task=t1', {
        keepPane: true,
      }),
    ).toBe('/app?pane=tasks&project=p-x&chat=1&msg=m3');
  });

  test('a project memory hit opens under its project; a team memory opens at home', () => {
    expect(memoryHitHref({ id: 'mem-p', projectId: 'p-x' }, '?scenario=01&pane=tasks')).toBe(
      '/app?scenario=01&project=p-x&chat=1&memories=1&memoryId=mem-p',
    );
    expect(memoryHitHref({ id: 'mem-t', projectId: null }, '?project=p-x&chat=1')).toBe(
      '/app?memories=1&memoryId=mem-t',
    );
  });

  test('a question row lands on its card through the same message jump the search uses', () => {
    expect(
      questionHitHref(
        { requestId: 'q1', threadId: 'chief-p', projectId: 'p1' },
        '?scenario=01&project=p1&pane=tasks',
      ),
    ).toBe('/app?scenario=01&project=p1&chat=1&msg=q1');
    expect(
      questionHitHref({ requestId: 'q2', threadId: 'chief-c', projectId: null }, '?pane=tasks'),
    ).toBe('/app?chief=chief-c&msg=q2');
    expect(questionHitHref({ requestId: 'q3', threadId: null, projectId: null }, '')).toBe(
      '/app?msg=q3',
    );
    expect(
      questionHitHref({ requestId: 'q4', threadId: 'chief-c', projectId: null }, '?pane=tasks', {
        keepPane: true,
      }),
    ).toBe('/app?pane=tasks&chief=chief-c&msg=q4');
    expect(
      questionHitHref({ requestId: 'q5', threadId: 'chief-c', projectId: null }, '?pane=tasks'),
    ).toBe('/app?chief=chief-c&msg=q5');
  });

  test('resolves jump steps: idle, focus, load-earlier, wait, and missing on cap/failure/end', () => {
    expect(
      messageJumpStep(null, {
        loaded: true,
        stream: [],
        hasEarlier: false,
        loadingEarlier: false,
        failedEarlier: false,
        pagesLoaded: 0,
      }),
    ).toEqual({ kind: 'idle' });

    expect(
      messageJumpStep('m1', {
        loaded: false,
        stream: [{ kind: 'user', id: 'm1', text: 'hi' }],
        hasEarlier: true,
        loadingEarlier: false,
        failedEarlier: false,
        pagesLoaded: 0,
      }),
    ).toEqual({ kind: 'wait' });

    expect(
      messageJumpStep('m1', {
        loaded: true,
        stream: [{ kind: 'robot', id: 'm1', markdown: 'ok', seconds: '' }],
        hasEarlier: true,
        loadingEarlier: false,
        failedEarlier: false,
        pagesLoaded: 0,
      }),
    ).toEqual({ kind: 'focus', messageId: 'm1' });

    expect(
      messageJumpStep('m1', {
        loaded: true,
        stream: [],
        hasEarlier: true,
        loadingEarlier: false,
        failedEarlier: false,
        pagesLoaded: 0,
      }),
    ).toEqual({ kind: 'load-earlier' });

    expect(
      messageJumpStep('m1', {
        loaded: true,
        stream: [],
        hasEarlier: true,
        loadingEarlier: true,
        failedEarlier: false,
        pagesLoaded: 1,
      }),
    ).toEqual({ kind: 'wait' });

    expect(
      messageJumpStep('m1', {
        loaded: true,
        stream: [],
        hasEarlier: true,
        loadingEarlier: false,
        failedEarlier: true,
        pagesLoaded: 1,
      }),
    ).toEqual({ kind: 'missing' });

    expect(
      messageJumpStep('m1', {
        loaded: true,
        stream: [],
        hasEarlier: false,
        loadingEarlier: false,
        failedEarlier: false,
        pagesLoaded: 0,
      }),
    ).toEqual({ kind: 'missing' });

    expect(
      messageJumpStep('m1', {
        loaded: true,
        stream: [],
        hasEarlier: true,
        loadingEarlier: false,
        failedEarlier: false,
        pagesLoaded: MAX_MESSAGE_JUMP_PAGES,
      }),
    ).toEqual({ kind: 'missing' });
  });
});
