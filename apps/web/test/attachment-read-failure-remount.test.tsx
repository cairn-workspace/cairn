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

function mountRoot(host: ReturnType<typeof installDom>['host']) {
  return createRoot(host as unknown as HTMLElement);
}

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
  const root = mountRoot(host);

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

it('reuses cached attachment text across bare and extension keys without refetching', async () => {
  const { host } = installDom();
  vi.spyOn(liveData, 'useLiveData').mockReturnValue({
    live: true,
    teamId: 'team-1',
    userName: '我',
    user: { displayName: '我', avatarUrl: null },
    instanceQuery: undefined,
  });
  const fetchMock = vi.fn(async () => new Response('<h1>Report</h1>', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Number.POSITIVE_INFINITY } } });
  let secondText: string | undefined;
  let secondError = false;
  function First() {
    useAttachmentFiles('att-shared-1', { name: 'report.html' });
    return null;
  }
  function Second() {
    const files = useAttachmentFiles('att-shared-1.html', { name: 'report.html' });
    secondText = files.text.data;
    secondError = files.text.isError;
    return null;
  }
  const root = mountRoot(host);
  flushSync(() =>
    root.render(h(QueryClientProvider, { client }, h(MemoryRouter, null, h(First)))),
  );
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 20));

  fetchMock.mockImplementation(async () => {
    throw new TypeError('Failed to fetch');
  });
  flushSync(() =>
    root.render(h(QueryClientProvider, { client }, h(MemoryRouter, null, h(Second)))),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(secondError).toBe(false);
  expect(secondText).toBe('<h1>Report</h1>');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  flushSync(() => root.unmount());
  client.clear();
});
