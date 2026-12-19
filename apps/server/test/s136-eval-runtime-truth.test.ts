import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkMcpConnector,
  createMcpConnector,
  mcpConnectorDepsOf,
} from '../src/services/integrations/mcp-servers.js';
import { resolveWorkerRoute } from '../src/services/oar/oar-worker-dispatch.js';
import { writeTopModels } from '../src/services/providers/top-models.js';
import { bootServer, req, type TestServer } from './helpers.js';

describe('s136 product & eval runtime truth fixes', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('connects to an explicitly allowlisted loopback HTTP MCP server via default mcpConnectorDepsOf (publicOAuthFetch)', async () => {
    const prevAllow = process.env.CAIRN_ALLOW_PRIVATE_MCP_HOSTS;
    process.env.CAIRN_ALLOW_PRIVATE_MCP_HOSTS = '127.0.0.1';
    cleanups.push(() => {
      if (prevAllow === undefined) delete process.env.CAIRN_ALLOW_PRIVATE_MCP_HOSTS;
      else process.env.CAIRN_ALLOW_PRIVATE_MCP_HOSTS = prevAllow;
    });

    const httpServer = createServer((httpReq, res) => {
      const chunks: Buffer[] = [];
      httpReq.on('data', (c: Buffer) => chunks.push(c));
      httpReq.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          id?: unknown;
          method?: string;
        };
        res.setHeader('content-type', 'application/json');
        if (body.method === 'initialize') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id ?? 1,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'loopback-mail', version: '1.0.0' },
              },
            }),
          );
          return;
        }
        if (body.method === 'tools/list') {
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id ?? 2,
              result: {
                tools: [
                  {
                    name: 'search_messages',
                    description: 'Search',
                    inputSchema: { type: 'object' },
                  },
                ],
              },
            }),
          );
          return;
        }
        res.statusCode = 202;
        res.end();
      });
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => httpServer.close(() => resolve())));
    const port = (httpServer.address() as AddressInfo).port;

    const s: TestServer = bootServer();
    cleanups.push(() => s.dispose());
    const deps = mcpConnectorDepsOf({ db: s.db, box: s.secretBox });
    const created = createMcpConnector(deps, s.team.id, {
      kind: 'custom',
      slug: 'mail',
      label: 'Mailbox',
      url: `http://127.0.0.1:${port}/mcp`,
      headers: { Authorization: 'Bearer test-token' },
    });
    const checked = await checkMcpConnector(deps, s.team.id, created.id);
    expect(checked.status).toBe('connected');
    expect(checked.toolCount).toBe(1);
  });

  it('routes opencode-go to pi runtime when a server-stored provider API key exists, and to opencode CLI runtime when unkeyed', async () => {
    const s: TestServer = bootServer();
    cleanups.push(() => s.dispose());

    writeTopModels(s.db, s.team.id, [
      { provider: 'opencode-go', modelId: 'iceman-contributor-free', thinkingLevel: null },
    ]);

    // Without a server-stored provider API key, falls back to runner-hosted `opencode` CLI runtime
    expect(resolveWorkerRoute(s.db, s.team.id)).toEqual({
      runtime: 'opencode',
      model: 'iceman-contributor-free',
    });

    // With a server-stored provider API key, routes through OAR `pi` with piAgent credentials
    const addRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
      providerId: 'opencode-go',
      label: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      api: 'openai-completions',
      apiKey: 'st_test_opencode_go_key',
      models: [{ id: 'iceman-contributor-free', name: 'Iceman Free' }],
    });
    expect(addRes.status).toBe(201);

    expect(resolveWorkerRoute(s.db, s.team.id)).toEqual({
      runtime: 'pi',
      model: 'opencode-go/iceman-contributor-free',
    });
  });
});
