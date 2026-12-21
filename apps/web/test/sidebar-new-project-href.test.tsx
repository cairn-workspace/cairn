import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveDataContext } from '../src/api/provider.js';
import { BoardSidebar } from '../src/board/sidebar.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { descendants, type ElementNode, installDom } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;

afterEach(async () => {
  if (activeRoot !== null) {
    await act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
});

async function renderSidebarNewProjectHref(initialUrl: string): Promise<string> {
  const { host } = installDom();
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  const container: unknown = host;
  if (!(container instanceof Element)) {
    throw new Error('Expected test host to be an Element');
  }
  activeRoot = createRoot(container);
  await act(() => {
    activeRoot?.render(
      <I18nProvider initialLocale="zh">
        <QueryClientProvider client={qc}>
          <MemoryRouter initialEntries={[initialUrl]}>
            <LiveDataContext.Provider
              value={{
                live: false,
                teamId: 'team_1',
                userName: 'Local Ian',
                user: { displayName: 'Local Ian', avatarUrl: null },
                instanceQuery: undefined,
              }}
            >
              <TooltipProvider>
                <BoardSidebar projects={[]} onSearch={() => {}} />
              </TooltipProvider>
            </LiveDataContext.Provider>
          </MemoryRouter>
        </QueryClientProvider>
      </I18nProvider>,
    );
  });
  const link = descendants(host).find((node: ElementNode) =>
    (node.attributes.get('href') ?? '').startsWith('/app/project/new'),
  );
  expect(link).toBeDefined();
  return link?.attributes.get('href') ?? '';
}

describe('BoardSidebar new project link query hygiene (#5639)', () => {
  it('strips board pane, task, message, artifact, and project query params from /app/project/new', async () => {
    const href = await renderSidebarNewProjectHref(
      '/app?project=proj_demo&pane=tasks&task=todo_demo&message=msg_demo&artifact=art_demo',
    );
    expect(href).toBe('/app/project/new');
  });

  it('retains only whitelisted scenario/sim params on /app/project/new', async () => {
    const href = await renderSidebarNewProjectHref(
      '/app?project=proj_demo&pane=tasks&task=todo_demo&scenario=demo&sim=fast',
    );
    expect(href).toBe('/app/project/new?scenario=demo&sim=fast');
  });
});
