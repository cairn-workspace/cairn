import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MACHINE_API_ROUTES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { createOarHostTools } from '../src/engine/cli-worker-tools.js';
import type { DaemonConfig } from '../src/machine/config.js';
import { statePaths } from '../src/machine/state.js';

describe('built-in MCP-free web_search worker host tool (#6440)', () => {
  test('exposes web_search in worker host tools and posts to MACHINE_API_ROUTES.oarWebSearch', async () => {
    const received: { url?: string; body?: unknown } = {};
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        received.url = req.url;
        received.body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            output: JSON.stringify({
              provider: 'tavily',
              results: [
                {
                  url: 'https://example.com',
                  title: 'Example',
                  text: 'Result body',
                  fetchedAt: '2026-12-23T00:00:00.000Z',
                },
              ],
              truncated: false,
            }),
          }),
        );
      });
    });

    const dir = mkdtempSync(join(tmpdir(), 'cairn-web-search-daemon-'));
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as AddressInfo).port;
      const paths = statePaths(dir);
      writeFileSync(
        paths.machineJson,
        JSON.stringify({
          machineId: 'm-1',
          token: 'a'.repeat(64),
          teamId: 'team_01',
          serverUrl: `http://127.0.0.1:${port}`,
        }),
      );
      const config: DaemonConfig = {
        serverUrl: `http://127.0.0.1:${port}`,
        name: 'test-runner',
        home: dir,
        workspacesDir: join(dir, 'workspaces'),
        foreground: true,
        skillsDir: join(dir, 'skills'),
        hookTimeoutMs: 10_000,
      };
      const tools = createOarHostTools(config, paths, {
        cwd: dir,
        sessionId: 'sess-1',
        runEpoch: () => 2,
        isClosed: () => false,
        onSessionClosed: () => {},
      });
      const webSearch = tools.find((t) => t.name === 'web_search');
      expect(webSearch).toBeDefined();
      const raw = await webSearch?.invoke({ query: 'cairn web search', maxResults: 3 });
      expect(received.url).toBe(MACHINE_API_ROUTES.oarWebSearch);
      expect(received.body).toEqual({
        sessionId: 'sess-1',
        runEpoch: 2,
        query: 'cairn web search',
        maxResults: 3,
      });
      expect(typeof raw).toBe('string');
      expect(JSON.parse(raw as string).provider).toBe('tavily');
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
