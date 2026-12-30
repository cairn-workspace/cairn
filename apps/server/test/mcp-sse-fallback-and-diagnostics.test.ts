import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { probeMcpServer } from '../src/services/integrations/mcp-servers-probe.js';
import { callConnectorTool } from '../src/services/integrations/mcp-servers-runtime.js';
import { bootServer } from './helpers.js';

interface RunningServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startLegacySseMcpServer(opts: {
  ssePath: string;
  postRejectStatus: 404 | 405;
}): Promise<RunningServer> {
  let sseRes: http.ServerResponse | null = null;
  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';
    if (method === 'POST' && url === opts.ssePath) {
      res.writeHead(opts.postRejectStatus, { 'content-type': 'text/plain' });
      res.end('Streamable HTTP not supported');
      return;
    }
    if (method === 'GET' && url === opts.ssePath) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write('event: endpoint\ndata: /messages?sessionId=legacy-1\n\n');
      sseRes = res;
      req.on('close', () => {
        if (sseRes === res) sseRes = null;
      });
      return;
    }
    if (method === 'POST' && url.startsWith('/messages')) {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: number | string;
          method?: string;
          params?: { name?: string };
        };
        res.writeHead(202);
        res.end('Accepted');
        if (body.id === undefined || sseRes === null) return;
        let result: unknown = {};
        if (body.method === 'initialize') {
          result = {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'legacy-sse-mcp', version: '1.0.0' },
          };
        } else if (body.method === 'tools/list') {
          result = {
            tools: [
              {
                name: 'legacy_ping',
                description: 'Ping over legacy SSE',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          };
        } else if (body.method === 'tools/call') {
          result = { content: [{ type: 'text', text: `sse-ok:${body.params?.name ?? ''}` }] };
        }
        sseRes.write(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`,
        );
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      if (sseRes !== null) {
        sseRes.end();
        sseRes = null;
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close();
  }
});

describe('MCP SSE auto-fallback and structured diagnostics (#6821)', () => {
  function makeDeps(fetchFn: typeof fetch, checkTimeoutMs = 3_000) {
    const s = bootServer({ authToken: null });
    closers.push(async () => s.dispose());
    return {
      db: s.db,
      box: s.secretBox,
      fetch: fetchFn,
      oauthFetch: fetchFn,
      oauthState: { registrations: new Map(), refreshes: new Map() },
      checkTimeoutMs,
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    };
  }

  test('falls back from Streamable HTTP 405 to legacy SSE transport on probe and runtime tool call', async () => {
    const legacy = await startLegacySseMcpServer({ ssePath: '/mcp', postRejectStatus: 405 });
    closers.push(legacy.close);
    const publicUrl = 'https://legacy-sse.example.test/mcp';
    const rewriteFetch: typeof fetch = (input, init) => {
      const raw =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const rewritten = raw.replace(new URL(publicUrl).origin, legacy.baseUrl);
      return globalThis.fetch(rewritten, init);
    };
    const deps = makeDeps(rewriteFetch);
    const serverProbe = await probeMcpServer(deps, publicUrl, {});
    expect(serverProbe).toMatchObject({
      status: 'connected',
      toolCount: 1,
      detectedTransport: 'sse',
    });

    const toolText = await callConnectorTool(
      deps,
      { slug: 'legacy', transport: 'http', url: publicUrl, headers: {} },
      'legacy_ping',
      {},
    );
    expect(toolText).toBe('sse-ok:legacy_ping');
  });

  test('falls back to SSE transport for /sse endpoint returning 404 on POST', async () => {
    const legacy = await startLegacySseMcpServer({ ssePath: '/sse', postRejectStatus: 404 });
    closers.push(legacy.close);
    const publicUrl = 'https://legacy-sse-404.example.test/sse';
    const rewriteFetch: typeof fetch = (input, init) => {
      const raw =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const rewritten = raw.replace(new URL(publicUrl).origin, legacy.baseUrl);
      return globalThis.fetch(rewritten, init);
    };
    const deps = makeDeps(rewriteFetch);
    const probe = await probeMcpServer(deps, publicUrl, {});
    expect(probe).toMatchObject({ status: 'connected', toolCount: 1, detectedTransport: 'sse' });
  });

  test('returns needs_auth without SSE fallback on HTTP 401 and 403', async () => {
    const url = 'https://mcp.auth-diag.example/sse';
    let calls401 = 0;
    const r401 = await probeMcpServer(
      makeDeps(async () => {
        calls401 += 1;
        return new Response('unauthorized', { status: 401 });
      }, 2_000),
      url,
      {},
    );
    expect(calls401).toBe(1);
    expect(r401).toMatchObject({ status: 'needs_auth', statusReason: 'unauthorized' });

    let calls403 = 0;
    const r403 = await probeMcpServer(
      makeDeps(async () => {
        calls403 += 1;
        return new Response('forbidden', { status: 403 });
      }, 2_000),
      url,
      {},
    );
    expect(calls403).toBe(1);
    expect(r403).toMatchObject({ status: 'needs_auth', statusReason: 'forbidden' });
  });

  test('returns timeout on HTTP handshake timeout', async () => {
    const r = await probeMcpServer(
      makeDeps(
        (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
        120,
      ),
      'https://mcp.timeout-diag.example/mcp',
      {},
    );
    expect(r).toMatchObject({ status: 'error', statusReason: 'timeout' });
  });
});
