import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOarHostTools,
  HostToolRejectedError,
  hostToolsRunnerCommand,
  nodeCliArgv,
  resolveDaemonMcpBridgeScript,
} from '../src/engine/cli-worker-tools.js';
import { statePaths } from '../src/machine/state.js';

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

  it('resolves standalone cairn-oar-mcp-bridge.mjs for source and bundled daemon entrypoints and falls back for legacy cli.mjs', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cairn-bridge-resolve-'));
    dirs.push(tmp);
    const bundledDir = join(tmp, 'bundled');
    const legacyDir = join(tmp, 'legacy');
    mkdirSync(bundledDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });
    const bundledCli = join(bundledDir, 'cli.mjs');
    const bundledBridge = join(bundledDir, 'cairn-oar-mcp-bridge.mjs');
    writeFileSync(bundledCli, '#!/usr/bin/env node\n');
    writeFileSync(bundledBridge, '#!/usr/bin/env node\n');
    const legacyCli = join(legacyDir, 'cli.mjs');
    writeFileSync(legacyCli, '#!/usr/bin/env node\n');

    const sourceCli = resolve(import.meta.dirname, '../src/cli.ts');
    expect(resolveDaemonMcpBridgeScript(sourceCli)).toMatch(/cairn-oar-mcp-bridge\.mjs$/);
    expect(resolveDaemonMcpBridgeScript(bundledCli)).toBe(bundledBridge);
    expect(resolveDaemonMcpBridgeScript(legacyCli)).toBeUndefined();

    const originalArgv1 = process.argv[1];
    try {
      process.argv[1] = bundledCli;
      expect(hostToolsRunnerCommand().args).toEqual([bundledBridge, 'mcp-bridge']);
      process.argv[1] = legacyCli;
      expect(hostToolsRunnerCommand().args).toEqual(nodeCliArgv(legacyCli, ['mcp-bridge']));
      process.argv[1] = sourceCli;
      const cmd = hostToolsRunnerCommand();
      expect(cmd.command.length).toBeGreaterThan(0);
      expect(cmd.args).toContain('mcp-bridge');
      expect(cmd.args[0]).toMatch(/cairn-oar-mcp-bridge\.mjs$/);
      const scratchCwd = mkdtempSync(join(tmpdir(), 'cairn-bridge-cwd-'));
      dirs.push(scratchCwd);
      const stdout = execFileSync(cmd.command, [...cmd.args, '--help'], {
        cwd: scratchCwd,
        encoding: 'utf8',
      });
      expect(stdout).toContain('mcp-bridge');
    } finally {
      if (originalArgv1 === undefined) process.argv.splice(1, 1);
      else process.argv[1] = originalArgv1;
    }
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
