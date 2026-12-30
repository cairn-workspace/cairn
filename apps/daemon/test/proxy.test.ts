import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterEach, describe, expect, test } from 'vitest';
import { followTerminalProxy, loopbackNoProxy } from '../src/machine/proxy.js';

describe('loopbackNoProxy', () => {
  test('127.0.0.1 server merged into existing NO_PROXY without swallowing entries', () => {
    expect(loopbackNoProxy({ NO_PROXY: 'example.com' }, 'http://127.0.0.1:8791')).toBe(
      'example.com,127.0.0.1',
    );
  });

  test('returns the loopback host alone when NO_PROXY is absent', () => {
    expect(loopbackNoProxy({}, 'http://localhost:8787')).toBe('localhost');
  });

  test('IPv6 literal (bracketed form) unwrapped and merged', () => {
    expect(loopbackNoProxy({}, 'http://[::1]:8787')).toBe('::1');
  });

  test('host already in the NO_PROXY list stays as-is', () => {
    expect(loopbackNoProxy({ NO_PROXY: '127.0.0.1,other' }, 'http://127.0.0.1:8791')).toBe(
      '127.0.0.1,other',
    );
  });

  test('lowercase no_proxy variant read the same way', () => {
    expect(loopbackNoProxy({ no_proxy: 'a.com' }, 'http://127.0.0.1:1')).toBe('a.com,127.0.0.1');
  });

  test('non-loopback server is not injected', () => {
    expect(loopbackNoProxy({}, 'https://cairn.example.com')).toBeUndefined();
  });

  test('missing serverUrl or bad URL is not injected', () => {
    expect(loopbackNoProxy({}, undefined)).toBeUndefined();
    expect(loopbackNoProxy({}, 'not-a-url')).toBeUndefined();
  });
});

describe('followTerminalProxy', () => {
  const original = getGlobalDispatcher();
  afterEach(() => setGlobalDispatcher(original));

  async function seenByProxy(
    serverUrl: string,
    names: (proxy: string) => NodeJS.ProcessEnv,
    urls: readonly string[],
  ) {
    const seen: string[] = [];
    const proxy = createServer((request, response) => {
      seen.push(request.url ?? '');
      response.end('proxied');
    });
    proxy.on('connect', (request, socket) => {
      seen.push(request.url ?? '');
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const env = names(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);
    followTerminalProxy(serverUrl, env);
    for (const url of urls)
      await fetch(url, { signal: AbortSignal.timeout(300) }).catch(() => undefined);
    await new Promise<void>((resolve) => {
      proxy.close(() => resolve());
      proxy.closeAllConnections();
    });
    return seen;
  }

  test.each([
    ['upper case', (p: string) => ({ HTTP_PROXY: p, HTTPS_PROXY: p })],
    ['lower case', (p: string) => ({ http_proxy: p, https_proxy: p })],
  ])('requests use the proxy the terminal is set to (%s)', async (_, names) => {
    const seen = await seenByProxy('https://cairn.example.com', names, [
      'https://cairn.example.com/api/machine/stream',
    ]);
    expect(seen).toEqual(['cairn.example.com:443']);
  });

  test.each([
    'http://127.0.0.1:9',
    'http://192.0.2.1.nowhere.local:9',
    'http://10.255.255.1:9',
    'http://100.64.0.9:9',
    'http://mac-mini.tail1234.ts.net:9',
    'http://mac-mini:9',
  ])('a server on this computer or an own network is reached directly: %s', async (server) => {
    const seen = await seenByProxy(server, (p) => ({ HTTP_PROXY: p }), [
      `${server}/`,
      'http://elsewhere.example/',
    ]);
    expect(seen.map((url) => new URL(url).hostname)).toEqual(['elsewhere.example']);
  });

  test('without a proxy in the terminal nothing changes', () => {
    expect(
      followTerminalProxy('https://cairn.example.com', { ALL_PROXY: 'socks5://x:1' }),
    ).toBeNull();
    expect(getGlobalDispatcher()).toBe(original);
  });
});
