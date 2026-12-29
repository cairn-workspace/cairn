import { describe, expect, test, vi } from 'vitest';
import type { OarRuntimeClient, OarRuntimeSession } from '../src/adapter-control.js';
import { openAndBindAdapterLifecycle } from '../src/adapter-lifecycle-open.js';
import type { HostToolsBridge } from '../src/mcp.js';
import { QUERY_RESULT_TOOL_DESCRIPTOR } from '../src/mcp-result-gate.js';
import {
  ANTIGRAVITY_CLIENT_NAME,
  buildEconomyToolsList,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOLS_NAME,
  type ToolEconomyCandidate,
} from '../src/mcp-tool-economy.js';
import type { OarStreamRecordPart } from '../src/stream-mapper.js';

function makeCandidate(name: string, alwaysLoad: boolean): ToolEconomyCandidate {
  return {
    name,
    description: `Tool ${name}`,
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    alwaysLoad,
  };
}

function makeFakeSession(id: string): OarRuntimeSession & { disposed: boolean } {
  const session = {
    id,
    disposed: false,
    async dispose() {
      session.disposed = true;
    },
  };
  return session as unknown as OarRuntimeSession & { disposed: boolean };
}

function makeFakeBridge(onReset?: () => void): {
  bridge: HostToolsBridge;
  markListed: (at?: number) => void;
  resetCount: () => number;
} {
  let toolsListedAt: number | null = null;
  let toolsListCount = 0;
  let resets = 0;
  const bridge = {
    socketPath: '/tmp/fake.sock',
    serverName: 'cairn-worker',
    tools: [],
    resources: [],
    async setTools() {},
    async close() {},
    readiness: () => ({
      initializedAt: toolsListedAt,
      toolsListedAt,
      toolsListCount,
    }),
    resetReadiness: () => {
      resets += 1;
      toolsListedAt = null;
      toolsListCount = 0;
      onReset?.();
    },
  } as unknown as HostToolsBridge;
  return {
    bridge,
    markListed: (at = Date.now()) => {
      toolsListedAt = at;
      toolsListCount += 1;
    },
    resetCount: () => resets,
  };
}

describe('issue #8055: native_lazy_list economy and host-tools readiness gate', () => {
  test('native_lazy_list collapses 8 alwaysLoad + 89 deferred connector tools to L1 + search/call', () => {
    const core = [
      'attach_file',
      'ask_user',
      'request_approval',
      'list_helper_options',
      'call_helper',
      'wait_helpers',
      'read_skill',
      'report_progress',
    ].map((name) => makeCandidate(name, true));
    const connectors = Array.from({ length: 89 }, (_, i) =>
      makeCandidate(`connector_github__issue_action_${i}`, false),
    );
    const listed = buildEconomyToolsList({
      permittedTools: [...core, ...connectors],
      clientName: ANTIGRAVITY_CLIENT_NAME,
      mcpLoadingTier: 'native_lazy_list',
      economy: undefined,
      queryResultTool: QUERY_RESULT_TOOL_DESCRIPTOR,
      hasStoredResults: false,
    });
    const names = listed.map((t) => t.name);
    expect(names).toEqual([
      ...core.map((t) => t.name),
      MCP_SEARCH_TOOLS_NAME,
      MCP_CALL_TOOL_NAME,
      QUERY_RESULT_TOOL_DESCRIPTOR.name,
    ]);
    expect(names.some((n) => n.startsWith('connector_github__'))).toBe(false);
  });

  test('passes on attempt 1 when tools/list completes before session open resolves', async () => {
    const { bridge, markListed } = makeFakeBridge();
    const s1 = makeFakeSession('native-1');
    const openSession = vi.fn(async () => {
      markListed(Date.now());
      return s1;
    });
    const client = { openSession } as unknown as OarRuntimeClient;
    const openDropParts: OarStreamRecordPart[] = [];
    const bound = await openAndBindAdapterLifecycle({
      runtime: 'antigravity',
      client,
      installation: { kind: 'available', via: 'executable', command: 'agy', version: '1.0.0' },
      resolvedInput: { sessionId: 'sess-1', runEpoch: 1, cwd: '/tmp', prompt: 'hi' },
      rawInput: { sessionId: 'sess-1', runEpoch: 1, cwd: '/tmp', prompt: 'hi' },
      options: {
        append: async () => ({ acceptedCount: 0, lastOarSeq: 0 }),
        reportStatus: async () => {},
      } as unknown as Parameters<typeof openAndBindAdapterLifecycle>[0]['options'],
      mcpServers: [],
      hostToolsBridge: bridge,
      enforceHostToolsReadiness: true,
      openDropParts,
      onWarmDisposed: () => {},
      onOpenedSession: () => {},
      onLifecycle: () => {},
      onCurrentSession: () => {},
    } as Parameters<typeof openAndBindAdapterLifecycle>[0]);
    expect(bound.session).toBe(s1);
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(s1.disposed).toBe(false);
  });

  test('retries once when attempt 1 misses tools/list before resolve and succeeds on attempt 2', async () => {
    const { bridge, markListed } = makeFakeBridge();
    const s1 = makeFakeSession('native-1');
    const s2 = makeFakeSession('native-2');
    let attempt = 0;
    const openSession = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) return s1;
      markListed(Date.now());
      return s2;
    });
    const client = { openSession } as unknown as OarRuntimeClient;
    const openDropParts: OarStreamRecordPart[] = [];
    const bound = await openAndBindAdapterLifecycle({
      runtime: 'antigravity',
      client,
      installation: { kind: 'available', via: 'executable', command: 'agy', version: '1.0.0' },
      resolvedInput: { sessionId: 'sess-2', runEpoch: 1, cwd: '/tmp', prompt: 'hi' },
      rawInput: { sessionId: 'sess-2', runEpoch: 1, cwd: '/tmp', prompt: 'hi' },
      options: {
        append: async () => ({ acceptedCount: 0, lastOarSeq: 0 }),
        reportStatus: async () => {},
      } as unknown as Parameters<typeof openAndBindAdapterLifecycle>[0]['options'],
      mcpServers: [],
      hostToolsBridge: bridge,
      enforceHostToolsReadiness: true,
      openDropParts,
      onWarmDisposed: () => {},
      onOpenedSession: () => {},
      onLifecycle: () => {},
      onCurrentSession: () => {},
    } as Parameters<typeof openAndBindAdapterLifecycle>[0]);
    expect(bound.session).toBe(s2);
    expect(openSession).toHaveBeenCalledTimes(2);
    expect(s1.disposed).toBe(true);
    expect(s2.disposed).toBe(false);
    expect(
      openDropParts.some(
        (p) => (p.payload as { event?: string }).event === 'host_tools_readiness_retry',
      ),
    ).toBe(true);
  });

  test('emits host_tools_unavailable and throws when both attempts miss tools/list', async () => {
    const { bridge } = makeFakeBridge();
    const s1 = makeFakeSession('native-1');
    const s2 = makeFakeSession('native-2');
    let attempt = 0;
    const openSession = vi.fn(async () => {
      attempt += 1;
      return attempt === 1 ? s1 : s2;
    });
    const client = { openSession } as unknown as OarRuntimeClient;
    const openDropParts: OarStreamRecordPart[] = [];
    await expect(
      openAndBindAdapterLifecycle({
        runtime: 'antigravity',
        client,
        installation: { kind: 'available', via: 'executable', command: 'agy', version: '1.0.0' },
        resolvedInput: { sessionId: 'sess-3', runEpoch: 1, cwd: '/tmp', prompt: 'hi' },
        rawInput: { sessionId: 'sess-3', runEpoch: 1, cwd: '/tmp', prompt: 'hi' },
        options: {
          append: async () => ({ acceptedCount: 0, lastOarSeq: 0 }),
          reportStatus: async () => {},
        } as unknown as Parameters<typeof openAndBindAdapterLifecycle>[0]['options'],
        mcpServers: [],
        hostToolsBridge: bridge,
        enforceHostToolsReadiness: true,
        openDropParts,
        onWarmDisposed: () => {},
        onOpenedSession: () => {},
        onLifecycle: () => {},
        onCurrentSession: () => {},
      }),
    ).rejects.toThrow(/host_tools_unavailable/);
    expect(openSession).toHaveBeenCalledTimes(2);
    expect(s1.disposed).toBe(true);
    expect(s2.disposed).toBe(true);
    expect(
      openDropParts.some(
        (p) => (p.payload as { event?: string }).event === 'host_tools_unavailable',
      ),
    ).toBe(true);
  });
});
