import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverOptions,
  DeliverResult,
  McpServer,
  RawEvent,
  SessionOptions,
} from '@botiverse/oar';
import { connectorToolName } from '@cairn/shared';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  filterConflictingStdioMcpServers,
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarWorkerSession,
} from '../src/engine/adapter.js';
import type { HostToolDefinition } from '../src/mcp/mcp.js';
import { searchToolsBm25f } from '../src/mcp/mcp-tool-economy.js';
import type { StdioMcpServerSpec } from '../src/mcp/stdio-mcp-proxy.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/fake-harness',
  version: 'test',
};
let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cairn-mcp-conflict-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function builtinTool(name: string, description: string): HostToolDefinition {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: {} },
    invoke: async () => `builtin:${name}`,
  };
}

async function inspectBridge(
  baseTools: readonly HostToolDefinition[],
  stdioSpecs: readonly StdioMcpServerSpec[],
) {
  let captured: McpServer[] = [];
  let toolNames: string[] = [];
  let cuaSearchNames: string[] = [];
  let browserSearchNames: string[] = [];
  const createClient = (): OarRuntimeClient => ({
    probeInstallation: async () => INSTALLATION,
    openSession: async (_inst, opts: SessionOptions): Promise<OarRuntimeSession> => {
      captured = [...(opts.mcpServers ?? [])];
      let observer: ((record: RawEvent) => void) | undefined;
      let seq = 0;
      type RawEventPayload = RawEvent extends infer E
        ? E extends RawEvent
          ? Omit<E, 'sessionId' | 'agentPath' | 'seq' | 'receivedAt'>
          : never
        : never;
      const emit = (record: RawEventPayload): RawEvent => {
        const full = {
          sessionId: 'native-1',
          agentPath: [],
          seq: seq++,
          receivedAt: 1000 + seq,
          ...record,
        } as RawEvent;
        observer?.(full);
        return full;
      };
      const prompt = async (input: string): Promise<ControlOutcome> => {
        const cairn = captured.find((s) => s.name === 'cairn');
        if (cairn === undefined || !('url' in cairn)) throw new Error('missing http cairn bridge');
        const client = new Client({ name: 'fake-harness', version: '1' });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(cairn.url), {
            requestInit: { headers: { ...(cairn.headers ?? {}) } },
          }),
        );
        try {
          toolNames = (await client.listTools()).tools.map((t) => t.name);
          if (toolNames.includes('mcp_search_tools')) {
            const cuaRes = await client.callTool({
              name: 'mcp_search_tools',
              arguments: { query: 'list_apps click', limit: 20 },
            });
            cuaSearchNames = (
              JSON.parse(
                ((cuaRes.content as Array<{ text?: string }>) ?? [])
                  .map((p) => p.text ?? '')
                  .join(''),
              ) as { matches: Array<{ name: string }> }
            ).matches.map((m) => m.name);
            const browserRes = await client.callTool({
              name: 'mcp_search_tools',
              arguments: { query: 'browser_navigate browser_snapshot', limit: 20 },
            });
            browserSearchNames = (
              JSON.parse(
                ((browserRes.content as Array<{ text?: string }>) ?? [])
                  .map((p) => p.text ?? '')
                  .join(''),
              ) as { matches: Array<{ name: string }> }
            ).matches.map((m) => m.name);
          }
        } finally {
          await client.close();
        }
        const request = emit({
          kind: 'request',
          id: 'p1',
          direction: 'toRuntime',
          body: { kind: 'prompt', input },
        });
        const response = emit({ kind: 'response', requestId: 'p1', body: { kind: 'accepted' } });
        emit({
          kind: 'frame',
          body: {
            type: 'fake/frame',
            native: {},
            events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
          },
        });
        return {
          kind: 'accepted',
          seq: request.seq,
          requestId: 'p1',
          request: request as never,
          response: response as never,
        };
      };
      return {
        id: 'native-1',
        rawEvents(next) {
          observer = next;
          return () => {
            observer = undefined;
          };
        },
        prompt,
        async deliver(input: string, options?: DeliverOptions): Promise<DeliverResult> {
          return {
            landed: 'prompted',
            inputId: options?.inputId ?? 'd1',
            result: await prompt(input),
          } as never;
        },
        async abort() {
          return { kind: 'accepted' } as never;
        },
        async dispose() {},
      } as OarRuntimeSession;
    },
  });
  await runOarWorkerSession(
    { sessionId: 'conflict-session', runEpoch: 1, runtime: 'codex', prompt: 'check', cwd: root },
    {
      createClient,
      append: (input) =>
        Promise.resolve({
          sessionId: input.sessionId,
          runEpoch: input.runEpoch,
          accepted: input.records.length,
          duplicates: 0,
          lastGlobalSeq: input.records.length,
        }),
      reportStatus: async () => undefined,
      retryBaseMs: 0,
      retryMaxMs: 0,
      sleep: async () => {},
      resolveStdioMcpServers: async () => stdioSpecs,
      hostToolsBridge: { directory: root, runnerCommand: process.execPath, tools: baseTools },
    },
  );
  return { toolNames, cuaSearchNames, browserSearchNames };
}

describe('builtin machineTools vs imported stdio MCP conflict isolation', () => {
  const STDIO_SPECS: StdioMcpServerSpec[] = [
    {
      slug: 'cua-driver',
      command: 'cua-driver',
      args: ['mcp'],
      tools: [
        {
          name: 'list_apps',
          description: 'Duplicate cua-driver list_apps',
          inputSchema: { type: 'object' },
        },
        {
          name: 'click',
          description: 'Duplicate cua-driver click',
          inputSchema: { type: 'object' },
        },
      ],
    },
    {
      slug: 'playwright',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
      tools: [
        {
          name: 'browser_navigate',
          description: 'Playwright navigate',
          inputSchema: { type: 'object' },
        },
        {
          name: 'browser_snapshot',
          description: 'Playwright snapshot',
          inputSchema: { type: 'object' },
        },
      ],
    },
    {
      slug: 'browsermcp',
      command: 'npx',
      args: ['-y', '@browsermcp/mcp@latest'],
      tools: [
        {
          name: 'browser_navigate',
          description: 'Logged-in Chrome navigate',
          inputSchema: { type: 'object' },
        },
      ],
    },
  ];
  test('blocks duplicate cua-driver and suppresses playwright when builtin browser_* exists while keeping browsermcp', async () => {
    const baseTools: HostToolDefinition[] = [
      builtinTool('list_apps', 'Builtin desktop list_apps'),
      builtinTool('click', 'Builtin desktop click'),
      builtinTool('browser_navigate', 'Builtin managed headless browser navigate'),
      builtinTool('browser_snapshot', 'Builtin managed headless browser snapshot'),
      builtinTool('browser_act', 'Builtin managed headless browser act'),
      ...Array.from({ length: 20 }, (_, i) => builtinTool(`filler_${i}`, 'Filler')),
    ].map((t) => ({ ...t, alwaysLoad: false }));
    const res = await inspectBridge(baseTools, STDIO_SPECS);
    expect(res.toolNames).toEqual([
      'mcp_search_tools',
      'mcp_call_tool',
      'mcp_execute_js',
      'query_result',
    ]);
    expect(res.cuaSearchNames).toContain('list_apps');
    expect(res.cuaSearchNames).not.toContain(connectorToolName('cua-driver', 'list_apps'));
    expect(res.browserSearchNames).toContain('browser_navigate');
    expect(res.browserSearchNames).not.toContain(
      connectorToolName('playwright', 'browser_navigate'),
    );
    expect(res.browserSearchNames).toContain(connectorToolName('browsermcp', 'browser_navigate'));
    const filtered = filterConflictingStdioMcpServers(baseTools, STDIO_SPECS);
    expect(filtered.map((s) => s.slug)).toEqual(['browsermcp']);
    const candidates = [
      ...baseTools,
      ...filtered.flatMap((spec) =>
        (spec.tools ?? []).map((t) => ({
          name: connectorToolName(spec.slug, t.name),
          description: t.description,
          inputSchema: { type: 'object', ...(t.inputSchema ?? {}) },
        })),
      ),
    ];
    const cuaHits = searchToolsBm25f(candidates, 'list_apps click', 20).map((m) => m.name);
    expect(cuaHits).toContain('list_apps');
    expect(cuaHits).not.toContain(connectorToolName('cua-driver', 'list_apps'));
    const browserHits = searchToolsBm25f(candidates, 'browser_navigate browser_snapshot', 20).map(
      (m) => m.name,
    );
    expect(browserHits).toContain('browser_navigate');
    expect(browserHits).not.toContain(connectorToolName('playwright', 'browser_navigate'));
    expect(browserHits).toContain(connectorToolName('browsermcp', 'browser_navigate'));
  });
  test('allows playwright when builtin browser_* is absent while still blocking cua-driver', async () => {
    const res = await inspectBridge(
      [builtinTool('list_apps', 'Builtin desktop list_apps')],
      STDIO_SPECS,
    );
    expect(res.toolNames).toContain('list_apps');
    expect(res.toolNames).not.toContain(connectorToolName('cua-driver', 'list_apps'));
    expect(res.cuaSearchNames).not.toContain(connectorToolName('cua-driver', 'list_apps'));
    expect(res.browserSearchNames).toContain(connectorToolName('playwright', 'browser_navigate'));
    expect(res.browserSearchNames).toContain(connectorToolName('browsermcp', 'browser_navigate'));
  });
});
