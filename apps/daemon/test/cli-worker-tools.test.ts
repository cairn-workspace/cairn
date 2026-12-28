import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOarHostTools,
  HostToolRejectedError,
  hostToolsRunnerCommand,
} from '../src/cli-worker-tools.js';
import { statePaths } from '../src/state.js';

describe('cli-worker-tools', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('constructs HostToolRejectedError with status, detail, and code', () => {
    const err = new HostToolRejectedError(403, 'FORBIDDEN', 'denied');
    expect(err.name).toBe('HostToolRejectedError');
    expect(err.status).toBe(403);
    expect(err.code).toBe('FORBIDDEN');
  });

  it('resolves hostToolsRunnerCommand with executable and mcp-bridge args', () => {
    const cmd = hostToolsRunnerCommand();
    expect(cmd.command.length).toBeGreaterThan(0);
    expect(cmd.args).toContain('mcp-bridge');
  });

  it('forwards non-empty ask_user attachmentIds and omits empty or undefined attachmentIds', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-cli-tools-'));
    dirs.push(home);
    const paths = statePaths(home);
    writeFileSync(
      paths.machineJson,
      JSON.stringify({
        machineId: 'm-1',
        teamId: '01234567-89ab-4cde-8f01-23456789abcd',
        serverUrl: 'http://127.0.0.1:9999',
      }),
    );
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ answer: 'ok' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    const tools = createOarHostTools(
      { serverUrl: 'http://127.0.0.1:9999' } as unknown as Parameters<typeof createOarHostTools>[0],
      paths,
      {
        cwd: home,
        sessionId: 'sess-1',
        runEpoch: () => 1,
        isClosed: () => false,
        onSessionClosed: () => {},
      },
    );
    const askUser = tools.find((tool) => tool.name === 'ask_user');
    expect(askUser).toBeDefined();

    const baseQuestions = [{ header: 'Pick', question: 'Which?', options: [{ label: 'A' }] }];
    await askUser?.invoke({ requestId: 'req-1', questions: baseQuestions });
    await askUser?.invoke({ requestId: 'req-2', questions: baseQuestions, attachmentIds: [] });
    await askUser?.invoke({
      requestId: 'req-3',
      questions: baseQuestions,
      attachmentIds: ['att-1'],
    });

    expect(bodies).toHaveLength(3);
    expect('attachmentIds' in (bodies[0] ?? {})).toBe(false);
    expect('attachmentIds' in (bodies[1] ?? {})).toBe(false);
    expect(bodies[2]?.attachmentIds).toEqual(['att-1']);
  });
});
