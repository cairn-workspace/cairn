import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostToolDefinition } from '@cairn/oar-runtime';
import { lazyStdioMcp } from '@cairn/oar-runtime';
import {
  CAIRN_HELPER_MCP_SERVER_NAME,
  CAIRN_HELPER_RO_MCP_SERVER_NAME,
  CAIRN_WORKER_MCP_SERVER_NAME,
  TOOL_NAMES,
} from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildOarWorkerRuntime, createOarHostTools } from '../src/engine/cli-worker-tools.js';
import type { DaemonConfig } from '../src/machine/config.js';
import type { StatePaths } from '../src/machine/state.js';
import type { MachineToolService } from '../src/machine/tools/service.js';
import {
  filterHelperHostTools,
  helperMcpServerName,
  startHelperMcpBridge,
} from '../src/runtime/oar/helper-crew/mcp-mount.js';
import { wrapRuntimesForReadOnlyHelpers } from '../src/runtime/oar/helper-crew/readonly-runtime.js';
import { SHARED_READONLY_ENV_KEY } from '../src/runtime/oar/helper-crew/types.js';
import { HelperCrewManager } from '../src/runtime/oar/helper-crew.js';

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

async function callHttpMcp(
  url: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const initRes = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'claude-code', version: '1.0.0' },
      },
    }),
  });
  const sessionId = initRes.headers.get('mcp-session-id');
  const reqHeaders: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...headers,
    ...(sessionId !== null ? { 'mcp-session-id': sessionId } : {}),
  };
  await fetch(url, {
    method: 'POST',
    headers: reqHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  const res = await fetch(url, {
    method: 'POST',
    headers: reqHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method, params }),
  });
  const text = await res.text();
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  const raw = dataLine !== undefined ? dataLine.slice(6) : text;
  return JSON.parse(raw) as Record<string, unknown>;
}

describe('Role-scoped MCP access and two-tier loading (#7775)', () => {
  it('sets cairn-worker server name, marks curated Worker/machine/5-core-helper built-ins as L1 (alwaysLoad: true), and marks 3 intervention helpers + Connectors as L2 (alwaysLoad: false)', () => {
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
    } as unknown as MachineToolService;

    const crew = new HelperCrewManager({
      parentSessionId: 'worker-sess-1',
      parentCwd: home,
    });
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
        helperCrew: crew,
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
      TOOL_NAMES.sendLater,
      TOOL_NAMES.subscribePr,
      TOOL_NAMES.watchUrl,
      TOOL_NAMES.unwatchUrl,
      'browser_open',
      'list_helper_options',
      'call_helper',
      'wait_helpers',
      'merge_helper',
      'list_helpers',
    ];
    for (const name of requiredL1Builtins) {
      expect(byName.get(name)?.alwaysLoad, `${name} must be L1 alwaysLoad: true`).toBe(true);
    }
    for (const l2Helper of ['send_helper', 'answer_helper', 'stop_helper']) {
      expect(byName.get(l2Helper)?.alwaysLoad, `${l2Helper} must be L2 alwaysLoad: false`).toBe(
        false,
      );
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

  it('filters helperTools and owner-card tools out of Helper toolsets and maps workspaceMode to role-scoped server names', () => {
    expect(helperMcpServerName('worktree')).toBe(CAIRN_HELPER_MCP_SERVER_NAME);
    expect(helperMcpServerName('shared')).toBe(CAIRN_HELPER_RO_MCP_SERVER_NAME);

    const sample: HostToolDefinition[] = [
      {
        name: 'ask_user',
        alwaysLoad: true,
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => '',
      },
      {
        name: 'request_approval',
        alwaysLoad: true,
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => '',
      },
      {
        name: 'reply_to_owner',
        alwaysLoad: true,
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => '',
      },
      {
        name: 'no_action_needed',
        alwaysLoad: true,
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => '',
      },
      {
        name: TOOL_NAMES.offerApp,
        alwaysLoad: true,
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => '',
      },
      {
        name: 'call_helper',
        alwaysLoad: true,
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => '',
      },
      {
        name: 'list_helpers',
        alwaysLoad: true,
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => '',
      },
      {
        name: 'web_search',
        alwaysLoad: true,
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => 'ok',
      },
      {
        name: 'connector_github__list_issues',
        alwaysLoad: false,
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => '[]',
      },
    ];

    const filtered = filterHelperHostTools(sample).map((t) => t.name);
    expect(filtered).toEqual(['web_search', 'connector_github__list_issues']);
  });

  it('mounts cairn-helper-ro for shared Helpers with strict read-only ACL on both tools/list and tools/call, and cairn-helper for worktree Helpers', async () => {
    const dir = makeTempDir('cairn-helper-mcp-');
    let writeCalls = 0;
    const tools: HostToolDefinition[] = [
      {
        name: 'web_search',
        alwaysLoad: true,
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        invoke: async () => 'search-ok',
      },
      {
        name: 'connector_github__list_issues',
        alwaysLoad: false,
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => 'issues-ok',
      },
      {
        name: 'connector_github__create_issue',
        alwaysLoad: false,
        inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
        invoke: async () => {
          writeCalls += 1;
          return 'created';
        },
      },
    ];

    const roMounted = await startHelperMcpBridge({
      runtime: 'claude',
      workspaceMode: 'shared',
      sessionId: 'helper-ro-1',
      tools,
      directory: dir,
      runnerCommand: '/opt/cairn/cairn-runner',
    });
    try {
      expect(roMounted.serverName).toBe(CAIRN_HELPER_RO_MCP_SERVER_NAME);
      expect(roMounted.server.name).toBe(CAIRN_HELPER_RO_MCP_SERVER_NAME);
      expect(roMounted.extraEnv).toEqual({ ENABLE_TOOL_SEARCH: 'true' });
      if (!('url' in roMounted.server)) throw new Error('expected HTTP server for claude');

      const listed = await callHttpMcp(
        roMounted.server.url,
        roMounted.server.headers ?? {},
        'tools/list',
      );
      const listedTools = ((listed.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
        (t) => t.name,
      );
      expect(listedTools).toContain('web_search');
      expect(listedTools).toContain('connector_github__list_issues');
      expect(listedTools).not.toContain('connector_github__create_issue');

      const blockedCall = await callHttpMcp(
        roMounted.server.url,
        roMounted.server.headers ?? {},
        'tools/call',
        { name: 'connector_github__create_issue', arguments: { title: 'nope' } },
      );
      expect(writeCalls).toBe(0);
      expect(
        Boolean(blockedCall.error) ||
          Boolean((blockedCall.result as { isError?: boolean } | undefined)?.isError),
      ).toBe(true);
    } finally {
      await roMounted.close();
    }

    const rwMounted = await startHelperMcpBridge({
      runtime: 'claude',
      workspaceMode: 'worktree',
      sessionId: 'helper-rw-1',
      tools,
      directory: dir,
      runnerCommand: '/opt/cairn/cairn-runner',
    });
    try {
      expect(rwMounted.serverName).toBe(CAIRN_HELPER_MCP_SERVER_NAME);
      expect(rwMounted.server.name).toBe(CAIRN_HELPER_MCP_SERVER_NAME);
      if (!('url' in rwMounted.server)) throw new Error('expected HTTP server for claude');

      const listed = await callHttpMcp(
        rwMounted.server.url,
        rwMounted.server.headers ?? {},
        'tools/list',
      );
      const listedTools = ((listed.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
        (t) => t.name,
      );
      expect(listedTools).toContain('connector_github__create_issue');

      await callHttpMcp(rwMounted.server.url, rwMounted.server.headers ?? {}, 'tools/call', {
        name: 'connector_github__create_issue',
        arguments: { title: 'allowed' },
      });
      expect(writeCalls).toBe(1);
    } finally {
      await rwMounted.close();
    }
  });

  it('omits ENABLE_TOOL_SEARCH when a Helper has zero L2 external Connectors', async () => {
    const dir = makeTempDir('cairn-helper-no-l2-');
    const mounted = await startHelperMcpBridge({
      runtime: 'claude',
      workspaceMode: 'shared',
      sessionId: 'helper-no-l2',
      tools: [
        {
          name: 'web_search',
          alwaysLoad: true,
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {} },
          invoke: async () => 'ok',
        },
      ],
      directory: dir,
      runnerCommand: '/opt/cairn/cairn-runner',
    });
    try {
      expect(mounted.extraEnv).toEqual({});
    } finally {
      await mounted.close();
    }
  });

  it('mounts role-scoped MCP via wrapRuntimesForReadOnlyHelpers for depth-1 Helpers, enforces depth-1 guard, and reuses parent stdio pool', async () => {
    const dir = makeTempDir('cairn-helper-wrap-');
    let stdioInvocations = 0;
    const sharedParentStdioTool: HostToolDefinition = {
      name: 'connector_linear__list_issues',
      alwaysLoad: false,
      annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: {} },
      invoke: async () => {
        stdioInvocations += 1;
        return 'from-parent-stdio-pool';
      },
    };
    const capturedSessions: Array<{
      mcpServers?: readonly { readonly name: string }[];
      env?: Readonly<Record<string, string | null>>;
    }> = [];
    const fakeInnerRuntime = {
      id: 'claude',
      async session(_installation: unknown, opts: Record<string, unknown>) {
        capturedSessions.push({
          mcpServers: opts.mcpServers as readonly { readonly name: string }[] | undefined,
          env: opts.env as Readonly<Record<string, string | null>> | undefined,
        });
        return {} as never;
      },
    };
    const cleanups: Array<() => Promise<void> | void> = [];
    const wrapped = wrapRuntimesForReadOnlyHelpers(
      { get: () => fakeInnerRuntime as never },
      undefined,
      {
        directory: dir,
        runnerCommand: '/opt/cairn/cairn-runner',
        getTools: () => [
          {
            name: 'web_search',
            alwaysLoad: true,
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: {} },
            invoke: async () => 'ok',
          },
          sharedParentStdioTool,
        ],
      },
      (cleanup) => {
        cleanups.push(cleanup);
      },
    );

    const rt = wrapped.get('claude');
    expect(rt).toBeDefined();
    await rt!.session({} as never, {
      cwd: dir,
      env: { CAIRN_HELPER_DEPTH: '1', [SHARED_READONLY_ENV_KEY]: '1' },
    });
    await rt!.session({} as never, {
      cwd: dir,
      env: { CAIRN_HELPER_DEPTH: '1' },
    });
    await rt!.session({} as never, {
      cwd: dir,
      env: { CAIRN_HELPER_DEPTH: '2' },
    });

    try {
      expect(capturedSessions[0]?.mcpServers?.map((s) => s.name)).toEqual([
        CAIRN_HELPER_RO_MCP_SERVER_NAME,
      ]);
      expect(capturedSessions[0]?.env?.ENABLE_TOOL_SEARCH).toBe('true');
      expect(capturedSessions[1]?.mcpServers?.map((s) => s.name)).toEqual([
        CAIRN_HELPER_MCP_SERVER_NAME,
      ]);
      expect(capturedSessions[2]?.mcpServers).toBeUndefined();

      const roServer = capturedSessions[0]?.mcpServers?.[0] as
        | { url?: string; headers?: Record<string, string> }
        | undefined;
      expect(roServer?.url).toBeDefined();
      await callHttpMcp(roServer!.url!, roServer!.headers ?? {}, 'tools/call', {
        name: 'connector_linear__list_issues',
        arguments: {},
      });
      expect(stdioInvocations).toBe(1);
    } finally {
      await Promise.allSettled(cleanups.map((fn) => Promise.resolve(fn())));
    }

    const depth1Crew = new HelperCrewManager({
      parentSessionId: 'helper-depth-1',
      parentCwd: dir,
      depth: 1,
    });
    const refused = await depth1Crew.callHelper({ runtime: 'claude', task: 'nested helper' });
    expect(refused).toMatchObject({ ok: false, refused: true, code: 'max_depth_exceeded' });
    await depth1Crew.closeAll();
  });

  it('supports Type B (antigravity) and Type C (codex) Helpers with role-scoped server names', async () => {
    const dir = makeTempDir('cairn-helper-tiers-');
    const tools: HostToolDefinition[] = [
      {
        name: 'web_search',
        alwaysLoad: true,
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => 'ok',
      },
      {
        name: 'connector_github__list_issues',
        alwaysLoad: false,
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {} },
        invoke: async () => '[]',
      },
    ];

    const agyMounted = await startHelperMcpBridge({
      runtime: 'antigravity',
      workspaceMode: 'shared',
      sessionId: 'helper-agy',
      tools,
      directory: dir,
      runnerCommand: '/opt/cairn/cairn-runner',
    });
    const codexMounted = await startHelperMcpBridge({
      runtime: 'codex',
      workspaceMode: 'worktree',
      sessionId: 'helper-codex',
      tools,
      directory: dir,
      runnerCommand: '/opt/cairn/cairn-runner',
    });
    try {
      expect(agyMounted.serverName).toBe(CAIRN_HELPER_RO_MCP_SERVER_NAME);
      expect(agyMounted.extraEnv).toEqual({});
      expect(codexMounted.serverName).toBe(CAIRN_HELPER_MCP_SERVER_NAME);
      expect(codexMounted.extraEnv).toEqual({});
    } finally {
      await agyMounted.close();
      await codexMounted.close();
    }
  });
});
