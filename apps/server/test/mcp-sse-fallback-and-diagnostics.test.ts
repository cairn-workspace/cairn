import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { parseMcpPaste } from '../src/services/integrations/mcp-paste-parser.js';
import { PasteParseError } from '../src/services/integrations/mcp-paste-types.js';
import {
  parseAndProbeMcpPaste,
  probeMcpPasteTarget,
  probeMcpServer,
} from '../src/services/integrations/mcp-servers-probe.js';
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
  test('falls back from Streamable HTTP 405 to legacy SSE transport on probe and runtime tool call', async () => {
    const legacy = await startLegacySseMcpServer({ ssePath: '/mcp', postRejectStatus: 405 });
    closers.push(legacy.close);
    const endpointUrl = `${legacy.baseUrl}/mcp`;

    const probe = await probeMcpPasteTarget(parseMcpPaste(endpointUrl).primary, {
      timeoutMs: 3_000,
    });
    expect(probe).toMatchObject({ status: 'connected', toolCount: 1, detectedTransport: 'sse' });

    const s = bootServer({ authToken: null });
    closers.push(async () => s.dispose());
    const deps = {
      db: s.db,
      box: s.secretBox,
      fetch: globalThis.fetch,
      oauthFetch: globalThis.fetch,
      oauthState: { registrations: new Map(), refreshes: new Map() },
      checkTimeoutMs: 3_000,
      dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    };
    const publicUrl = 'https://legacy-sse.example.test/mcp';
    const rewriteFetch: typeof fetch = (input, init) => {
      const raw =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const rewritten = raw.replace(new URL(publicUrl).origin, legacy.baseUrl);
      return globalThis.fetch(rewritten, init);
    };
    deps.fetch = rewriteFetch;
    deps.oauthFetch = rewriteFetch;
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
    const endpointUrl = `${legacy.baseUrl}/sse`;
    const probe = await probeMcpPasteTarget(parseMcpPaste(endpointUrl).primary, {
      timeoutMs: 3_000,
    });
    expect(probe).toMatchObject({ status: 'connected', toolCount: 1, detectedTransport: 'sse' });
  });

  test('returns structured diagnostics without SSE fallback on HTTP 401 and 403', async () => {
    const target = parseMcpPaste('https://mcp.auth-diag.example/sse').primary;
    let calls401 = 0;
    const r401 = await probeMcpPasteTarget(target, {
      timeoutMs: 2_000,
      fetchImpl: async () => {
        calls401 += 1;
        return new Response('unauthorized', { status: 401 });
      },
    });
    expect(calls401).toBe(1);
    expect(r401).toMatchObject({
      status: 'needs_reauth',
      httpStatus: 401,
      diagnostics: {
        statusReason: 'unauthorized',
        httpStatus: 401,
        endpoint: 'https://mcp.auth-diag.example/sse',
        stderrTail: null,
      },
    });
    if (r401.status === 'needs_reauth') expect(r401.diagnostics?.hint).toBeTruthy();

    let calls403 = 0;
    const r403 = await probeMcpPasteTarget(target, {
      timeoutMs: 2_000,
      fetchImpl: async () => {
        calls403 += 1;
        return new Response('forbidden', { status: 403 });
      },
    });
    expect(calls403).toBe(1);
    expect(r403).toMatchObject({
      status: 'needs_reauth',
      httpStatus: 403,
      diagnostics: {
        statusReason: 'forbidden',
        httpStatus: 403,
        endpoint: 'https://mcp.auth-diag.example/sse',
        stderrTail: null,
      },
    });
  });

  test('returns structured diagnostics on HTTP handshake timeout', async () => {
    const target = parseMcpPaste('https://mcp.timeout-diag.example/mcp').primary;
    const r = await probeMcpPasteTarget(target, {
      timeoutMs: 120,
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    expect(r).toMatchObject({
      status: 'error',
      statusReason: 'timeout',
      diagnostics: {
        statusReason: 'timeout',
        httpStatus: null,
        endpoint: 'https://mcp.timeout-diag.example/mcp',
        stderrTail: null,
      },
    });
    if (r.status === 'error') expect(r.diagnostics?.hint).toBeTruthy();
  });

  test('reports command_not_found with actionable install hint when uvx is missing (ENOENT)', async () => {
    const result = await probeMcpPasteTarget(
      {
        kind: 'stdio',
        sourceFormat: 'direct-command',
        name: 'missing-uvx',
        slug: 'missing-uvx',
        command: 'uvx',
        args: ['mcp-server-git'],
        env: { PATH: '/nonexistent-cairn-path' },
        requiredSecrets: [],
      },
      { timeoutMs: 2_000 },
    );
    expect(result).toMatchObject({
      status: 'error',
      statusReason: 'command_not_found',
      diagnostics: { statusReason: 'command_not_found', httpStatus: null },
    });
    if (result.status === 'error') expect(result.diagnostics?.hint?.toLowerCase()).toContain('uv');
  });

  test('captures last 20 lines of stdio stderr and redacts secret values', async () => {
    const secretVal = 'sk-live-secret-token-99887766';
    const dir = mkdtempSync(join(tmpdir(), 'cairn-mcp-diag-'));
    closers.push(async () => rmSync(dir, { recursive: true, force: true }));
    const scriptPath = join(dir, 'stderr-fail.mjs');
    writeFileSync(
      scriptPath,
      'for (let i = 1; i <= 25; i++) { process.stderr.write("diag-line-" + i + " token=" + process.env.API_KEY + "\\n"); } process.exit(1);\n',
    );
    const { probe } = await parseAndProbeMcpPaste(
      JSON.stringify({
        mcpServers: {
          broken: { command: 'node', args: [scriptPath], env: { API_KEY: secretVal } },
        },
      }),
      { probe: true, probeOptions: { timeoutMs: 3_000 } },
    );
    expect(probe?.status).toBe('error');
    if (probe?.status === 'error') {
      const tail = probe.diagnostics?.stderrTail ?? '';
      const lines = tail.split('\n').filter((l) => l.length > 0);
      expect(lines.length).toBe(20);
      expect(lines[0]).toContain('diag-line-6');
      expect(lines[19]).toContain('diag-line-25');
      expect(tail).not.toContain(secretVal);
      expect(probe.message).not.toContain(secretVal);
    }
  });

  test('parseMcpPaste rejects empty and malformed inputs cleanly with PasteParseError', () => {
    const malformed = [
      '',
      '   \t\n  ',
      '{',
      '{"mcpServers": {',
      'cursor://anysphere.cursor-deeplink/mcp/install?config=%%%invalid',
      'claude mcp add',
      'curl -H "unterminated',
      String.fromCharCode(0, 1, 2),
    ];
    for (const input of malformed) {
      expect(() => parseMcpPaste(input)).toThrow(PasteParseError);
    }
  });
});
