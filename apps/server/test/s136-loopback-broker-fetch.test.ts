import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type Dispatcher,
  getGlobalDispatcher,
  ProxyAgent,
  setGlobalDispatcher,
  fetch as undiciFetch,
} from 'undici';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBrokerFetch } from '../src/integrations/connector-url-safety.js';

function listenLoopback(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, port: addr.port });
    });
  });
}

function closeServer(server: Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

describe('s136 createBrokerFetch loopback/private MCP proxy bypass', () => {
  let targetServer: Server | undefined;
  let targetPort = 0;
  let targetHits = 0;

  let proxyServer: Server | undefined;
  let proxyPort = 0;
  let proxyHits = 0;

  let proxyAgent: ProxyAgent | undefined;
  let originalDispatcher: Dispatcher | undefined;
  let originalGlobalFetch: typeof globalThis.fetch | undefined;

  beforeEach(async () => {
    targetHits = 0;
    proxyHits = 0;

    const target = await listenLoopback(async (req, res) => {
      targetHits += 1;
      if (req.url === '/redirect') {
        res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/mcp` });
        res.end();
        return;
      }
      const body = await readBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          method: req.method,
          url: req.url,
          headers: req.headers,
          body,
        }),
      );
    });
    targetServer = target.server;
    targetPort = target.port;

    const proxy = await listenLoopback((_req, res) => {
      proxyHits += 1;
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('host is not on the allow list');
    });
    proxy.server.on('connect', (_req, socket) => {
      proxyHits += 1;
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
    });
    proxyServer = proxy.server;
    proxyPort = proxy.port;

    originalDispatcher = getGlobalDispatcher();
    originalGlobalFetch = globalThis.fetch;
    proxyAgent = new ProxyAgent(`http://127.0.0.1:${proxyPort}`);
    setGlobalDispatcher(proxyAgent);
    const activeProxyAgent = proxyAgent;
    const proxiedFetch = async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ): Promise<Response> => {
      const target = input instanceof Request ? input.url : input;
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const method = init?.method ?? (input instanceof Request ? input.method : undefined);
      const res = await undiciFetch(target, {
        ...(method ? { method } : {}),
        headers: [...headers.entries()],
        dispatcher: activeProxyAgent,
      });
      const body = res.status === 204 || res.status === 304 ? null : await res.arrayBuffer();
      return new Response(body, {
        status: res.status,
        statusText: res.statusText,
        headers: new Headers([...res.headers.entries()]),
      });
    };
    globalThis.fetch = proxiedFetch;
  });

  afterEach(async () => {
    if (originalGlobalFetch) {
      globalThis.fetch = originalGlobalFetch;
    }
    if (originalDispatcher) {
      setGlobalDispatcher(originalDispatcher);
    }
    if (proxyAgent) {
      await proxyAgent.close();
    }
    await Promise.all([closeServer(targetServer), closeServer(proxyServer)]);
  });

  it('connects directly to authorized 127.0.0.1 MCP target with (url, init) and zero hits to 403 HTTP proxy', async () => {
    const targetUrl = `http://127.0.0.1:${targetPort}/mcp`;

    const proxiedRes = await globalThis.fetch(targetUrl);
    expect(proxiedRes.status).toBe(403);
    expect(proxyHits).toBe(1);
    expect(targetHits).toBe(0);
    proxyHits = 0;

    const brokerFetch = createBrokerFetch({
      allowPrivateMcpHosts: true,
      env: { CAIRN_ALLOW_PRIVATE_MCP_HOSTS: '127.0.0.1' },
    });

    const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    const res = await brokerFetch(targetUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: payload,
    });

    expect(res.status).toBe(200);
    expect(proxyHits).toBe(0);
    expect(targetHits).toBe(1);

    const json = (await res.json()) as {
      ok: boolean;
      method: string;
      url: string;
      headers: Record<string, string>;
      body: string;
    };
    expect(json.ok).toBe(true);
    expect(json.method).toBe('POST');
    expect(json.url).toBe('/mcp');
    expect(json.headers.accept).toBe('application/json, text/event-stream');
    expect(json.body).toBe(payload);
  });

  it('connects directly when passed a Request instance, merges init headers, and keeps redirect: manual', async () => {
    const targetUrl = `http://127.0.0.1:${targetPort}/mcp`;
    const brokerFetch = createBrokerFetch({
      allowPrivateMcpHosts: true,
      env: { CAIRN_ALLOW_PRIVATE_MCP_HOSTS: '127.0.0.1' },
    });

    const req = new Request(targetUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-from-request': 'kept',
        'x-override': 'old',
      },
      body: JSON.stringify({ probe: true }),
    });

    const res = await brokerFetch(req, {
      headers: { 'x-override': 'new' },
    });

    expect(res.status).toBe(200);
    expect(proxyHits).toBe(0);
    expect(targetHits).toBe(1);

    const json = (await res.json()) as {
      method: string;
      headers: Record<string, string>;
      body: string;
    };
    expect(json.method).toBe('POST');
    expect(json.headers['x-from-request']).toBe('kept');
    expect(json.headers['x-override']).toBe('new');
    expect(json.body).toBe(JSON.stringify({ probe: true }));

    const redirectRes = await brokerFetch(new Request(`http://127.0.0.1:${targetPort}/redirect`));
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('location')).toBe(targetUrl);
    expect(proxyHits).toBe(0);
  });

  it('keeps routing public hosts through baseFetch/proxy and preserves SSRF rejection + fetchImpl test stubs', async () => {
    const targetUrl = `http://127.0.0.1:${targetPort}/mcp`;

    const publicBrokerFetch = createBrokerFetch({
      allowPrivateMcpHosts: true,
      env: { CAIRN_ALLOW_PRIVATE_MCP_HOSTS: '127.0.0.1' },
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    await expect(publicBrokerFetch('https://example.com/mcp')).rejects.toThrow();
    expect(proxyHits).toBe(1);

    proxyHits = 0;
    const unauthBrokerFetch = createBrokerFetch({
      allowPrivateMcpHosts: true,
      env: {},
    });
    await expect(unauthBrokerFetch(targetUrl)).rejects.toThrow();
    expect(targetHits).toBe(0);
    expect(proxyHits).toBe(0);

    let stubCalls = 0;
    const stubFetch: typeof fetch = async () => {
      stubCalls += 1;
      return new Response('stubbed', { status: 202 });
    };
    const stubBrokerFetch = createBrokerFetch({
      fetchImpl: stubFetch,
      allowPrivateMcpHosts: true,
      env: { CAIRN_ALLOW_PRIVATE_MCP_HOSTS: '127.0.0.1' },
    });
    const stubRes = await stubBrokerFetch(targetUrl);
    expect(stubRes.status).toBe(202);
    expect(stubCalls).toBe(1);
    expect(targetHits).toBe(0);
    expect(proxyHits).toBe(0);
  });
});
