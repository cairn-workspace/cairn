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

describe('worker read-only history host tools (#8577)', () => {
  test('mounts search_history and read_history and posts session-bound payloads', async () => {
    const received: { url: string; body: unknown }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const url = req.url ?? '';
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        received.push({ url, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        if (url === MACHINE_API_ROUTES.oarHistorySearch) {
          res.end(
            JSON.stringify({
              trust: 'untrusted-history',
              sessionId: 'sess-hist-1',
              hits: [{ seq: 2, runEpoch: 1, kind: 'assistant', at: 100, snippet: 'pre-compact' }],
              truncated: false,
              nextBeforeSeq: null,
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            trust: 'untrusted-history',
            sessionId: 'sess-hist-1',
            entries: [
              {
                seq: 2,
                runEpoch: 1,
                kind: 'assistant',
                at: 100,
                content: 'full pre-compact entry',
                totalChars: 22,
                nextOffset: null,
                preCompaction: true,
              },
            ],
          }),
        );
      });
    });

    const dir = mkdtempSync(join(tmpdir(), 'cairn-worker-history-daemon-'));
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
        sessionId: 'sess-hist-1',
        runEpoch: () => 2,
        isClosed: () => false,
        onSessionClosed: () => {},
      });

      const searchTool = tools.find((t) => t.name === 'search_history');
      const readTool = tools.find((t) => t.name === 'read_history');
      expect(searchTool?.annotations?.readOnlyHint).toBe(true);
      expect(readTool?.annotations?.readOnlyHint).toBe(true);
      expect(searchTool?.alwaysLoad).toBe(true);
      expect(readTool?.alwaysLoad).toBe(true);

      const searchOut = await searchTool?.invoke({ query: 'pre-compact', limit: 5 });
      expect(JSON.parse(searchOut as string).hits[0].seq).toBe(2);

      const readOut = await readTool?.invoke({ seqs: [2], maxChars: 500 });
      expect(JSON.parse(readOut as string).entries[0].content).toBe('full pre-compact entry');

      expect(received).toEqual([
        {
          url: MACHINE_API_ROUTES.oarHistorySearch,
          body: { sessionId: 'sess-hist-1', runEpoch: 2, query: 'pre-compact', limit: 5 },
        },
        {
          url: MACHINE_API_ROUTES.oarHistoryRead,
          body: { sessionId: 'sess-hist-1', runEpoch: 2, seqs: [2], maxChars: 500 },
        },
      ]);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
