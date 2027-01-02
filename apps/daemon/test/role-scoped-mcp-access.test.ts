import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lazyStdioMcp } from '@cairn/oar-runtime';
import { CAIRN_WORKER_MCP_SERVER_NAME, TOOL_NAMES } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildOarWorkerRuntime, createOarHostTools } from '../src/engine/cli-worker-tools.js';
import type { DaemonConfig } from '../src/machine/config.js';
import type { StatePaths } from '../src/machine/state.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Role-scoped MCP access and two-tier loading (#7775)', () => {
  it('sets cairn-worker server name and marks 100% of built-in Worker, and machine tools as L1 (alwaysLoad: true) and Connectors as L2 (alwaysLoad: false)', () => {
    const home = makeTempDir('cairn-mcp-worker-');
    const runtime = buildOarWorkerRuntime({
      home,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
    });
    expect(runtime.adapter.hostToolsBridge?.serverName).toBe(CAIRN_WORKER_MCP_SERVER_NAME);

    const config = { serverUrl: 'http://127.0.0.1:1' } as DaemonConfig;
    const paths = { home } as StatePaths;
    const stubMachineTools = {
      hostTools: () => [
        {
          name: 'browser_open',
          alwaysLoad: true,
          description: 'Open browser',
          inputSchema: { type: 'object', properties: {} },
          invoke: async () => 'ok',
        },
      ],
    } as never;

    const tools = createOarHostTools(
      config,
      paths,
      {
        cwd: home,
        sessionId: 'worker-sess-1',
        runEpoch: () => 1,
        isClosed: () => false,
        onSessionClosed: () => {},
      },
      stubMachineTools,
      {
        connectorTools: [
          {
            name: 'connector_github__list_issues',
            description: 'List GitHub issues',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'connector_github__create_issue',
            description: 'Create GitHub issue',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    );

    const byName = new Map(tools.map((t) => [t.name, t]));
    const requiredL1Builtins = [
      'ask_user',
      'request_approval',
      'no_action_needed',
      'web_search',
      'attach_file',
      'read_attachment',
      'read_mention',
      'get_secret',
      TOOL_NAMES.offerApp,
      TOOL_NAMES.watch,
      'browser_open',
    ];
    for (const name of requiredL1Builtins) {
      expect(byName.get(name)?.alwaysLoad, `${name} must be L1 alwaysLoad: true`).toBe(true);
    }
    expect(byName.get('reply_to_owner')).toBeUndefined();

    expect(byName.get('connector_github__list_issues')?.alwaysLoad).toBe(false);
    expect(byName.get('connector_github__create_issue')?.alwaysLoad).toBe(false);

    const stdioProxy = lazyStdioMcp({
      slug: 'linear',
      command: 'echo',
      args: [],
      tools: [
        {
          name: 'list_issues',
          description: 'List issues',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
      ],
    });
    expect(stdioProxy.tools[0]?.alwaysLoad).toBe(false);
  });
});
