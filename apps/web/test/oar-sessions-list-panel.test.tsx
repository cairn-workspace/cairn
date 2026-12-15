import { type OarSession, oarSessionStatusSchema } from '@cairn/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  OarSessionsPageView,
  oarCoordinatorThreadPath,
  SessionsListPanel,
  type SessionsListState,
} from '../src/oar/sessions-list-panel.js';

function session(
  overrides: Partial<OarSession> & Pick<OarSession, 'id' | 'kind'>,
): OarSession {
  return {
    teamId: 'team-1',
    runtime: 'antigravity',
    runtimeSessionId: null,
    machineId: null,
    status: 'warm_idle',
    runEpoch: 1,
    nextGlobalSeq: 1,
    epochCursors: {},
    checkpointEveryRecords: 10,
    disposeAfterIdleMs: null,
    createdAt: 0,
    updatedAt: 0,
    closedAt: null,
    ...overrides,
  };
}

function renderList(sessions: OarSession[]): string {
  const state: SessionsListState = { status: 'ready', sessions, error: null };
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(MemoryRouter, {
        initialEntries: ['/oar/sessions'],
        children: createElement(SessionsListPanel, { state }),
      }),
    }),
  );
}

describe('oarCoordinatorThreadPath', () => {
  test('encodes the thread id once', () => {
    expect(oarCoordinatorThreadPath('chief-thread/1')).toBe(
      '/oar/coordinator/chief-thread%2F1',
    );
  });

  test('rejects an empty thread id', () => {
    expect(() => oarCoordinatorThreadPath('   ')).toThrow();
  });
});

describe('SessionsListPanel coordinator links', () => {
  test('links a coordinator session that carries a runtime thread id', () => {
    const html = renderList([
      session({ id: 'coord-1', kind: 'coordinator', runtimeSessionId: 'chief-runtime-1' }),
    ]);

    expect(html).toContain('data-testid="oar-coordinator-session-link"');
    expect(html).toContain('href="/oar/coordinator/chief-runtime-1"');
    expect(html).not.toContain('data-testid="oar-session-static"');
  });

  test('falls back to the chief- thread id when runtimeSessionId is absent', () => {
    const html = renderList([
      session({ id: 'chief-thread-9', kind: 'coordinator', runtimeSessionId: null }),
    ]);

    expect(html).toContain('data-testid="oar-coordinator-session-link"');
    expect(html).toContain('href="/oar/coordinator/chief-thread-9"');
    expect(html).not.toContain('data-testid="oar-session-static"');
  });

  test('trims the chief- thread id before building the route', () => {
    const html = renderList([
      session({ id: '  chief-thread-trimmed  ', kind: 'coordinator' }),
    ]);

    expect(html).toContain('href="/oar/coordinator/chief-thread-trimmed"');
  });

  test('keeps a coordinator row with no thread id honest and non-clickable', () => {
    const html = renderList([
      session({ id: 'coord-static', kind: 'coordinator', runtimeSessionId: '  ' }),
    ]);

    expect(html).toContain('data-testid="oar-session-static"');
    expect(html).not.toContain('data-testid="oar-coordinator-session-link"');
    expect(html).not.toContain('href="/oar/coordinator/coord-static"');
  });

  test('links worker sessions to the worker stream route', () => {
    const html = renderList([session({ id: 'worker-1', kind: 'worker' })]);

    expect(html).toContain('data-testid="oar-session-link"');
    expect(html).toContain('href="/oar/sessions/worker-1"');
    expect(html).not.toContain('data-testid="oar-session-static"');
  });
});

describe('SessionsListPanel exhaustive status localization and back navigation', () => {
  test('renders a localized Chinese label for every OarSessionStatus without raw snake_case', () => {
    for (const status of oarSessionStatusSchema.options) {
      const html = renderList([session({ id: `worker-${status}`, kind: 'worker', status })]);
      expect(html, `status ${status} must not render raw key`).not.toContain(`>${status}<`);
      expect(html, `status ${status} must not contain snake_case underscore`).not.toMatch(
        />[a-z]+_[a-z_]+</,
      );
    }
  });

  test('renders a back link to /app in the sessions page header', () => {
    const state: SessionsListState = { status: 'ready', sessions: [], error: null };
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(MemoryRouter, {
          initialEntries: ['/oar/sessions'],
          children: createElement(OarSessionsPageView, { state }),
        }),
      }),
    );
    expect(html).toContain('data-testid="oar-sessions-back-link"');
    expect(html).toContain('href="/app"');
  });
});
