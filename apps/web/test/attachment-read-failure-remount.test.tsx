import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import * as liveData from '../src/api/provider.js';
import { useAttachmentFiles } from '../src/board/file-data.js';
import { installDom } from './mini-dom.js';

afterEach(() => vi.restoreAllMocks());

it('a missing attachment stays failed when its chat row remounts instead of loading again', async () => {
  const { host } = installDom();
  vi.spyOn(liveData, 'useLiveData').mockReturnValue({
    live: true,
    teamId: 'team-1',
    userName: '我',
    user: { displayName: '我', avatarUrl: null },
    instanceQuery: undefined,
  });
  const fetchMock = vi.fn(async () => new Response('gone', { status: 404 }));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Number.POSITIVE_INFINITY } } });
  const seen: string[] = [];
  function Row() {
    const files = useAttachmentFiles('team-1/att-missing.html', { name: 'prototype.html' });
    seen.push(files.text.isError ? 'failed' : files.text.isPending ? 'loading' : 'ready');
    return null;
  }
  const tree = (showRow: boolean) =>
    h(QueryClientProvider, { client }, h(MemoryRouter, null, showRow ? h(Row) : null));
  const root = createRoot(host as unknown as HTMLElement);

  flushSync(() => root.render(tree(true)));
  await vi.waitFor(() => expect(seen.at(-1)).toBe('failed'));
  flushSync(() => root.render(tree(false)));
  seen.length = 0;
  flushSync(() => root.render(tree(true)));
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(seen).not.toContain('loading');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  flushSync(() => root.unmount());
  client.clear();
});
