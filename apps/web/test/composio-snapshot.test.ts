import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SAMPLE_RESPONSE = {
  toolkits: [
    {
      slug: 'gmail',
      name: 'Gmail',
      description: 'Email',
      category: 'communication',
      logo: 'https://logos.composio.dev/api/gmail',
      tools: 10,
    },
  ],
};

describe('loadComposioSnapshot', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('window', {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not cache an empty list after an HTTP error and recovers on retry', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(SAMPLE_RESPONSE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const mod = await import('../src/resources/connect-apps/composio-snapshot.js');
    const first = await mod.loadComposioSnapshot();
    expect(first).toEqual([]);

    const second = await mod.loadComposioSnapshot();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(second).toHaveLength(1);
    expect(second[0]?.slug).toBe('gmail');

    const third = await mod.loadComposioSnapshot();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(third).toBe(second);
  });

  it('does not cache an empty list after a network rejection and recovers on retry', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(SAMPLE_RESPONSE), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const mod = await import('../src/resources/connect-apps/composio-snapshot.js');
    const first = await mod.loadComposioSnapshot();
    expect(first).toEqual([]);

    const second = await mod.loadComposioSnapshot();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(second).toHaveLength(1);
  });
});
