import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverOptions,
  DeliverResult,
  McpServer,
  RawEvent,
  SessionOptions,
} from '@botiverse/oar';
import { connectorToolName, OAR_HARNESS_CATALOG } from '@cairn/shared';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarWorkerSession,
} from '../src/engine/adapter.js';
import { supportsHttpMcpHostTools } from '../src/mcp/mcp.js';
import { MCP_CALL_TOOL_NAME, MCP_SEARCH_TOOLS_NAME } from '../src/mcp/mcp-tool-economy.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/fake-harness',
  version: 'test',
};

const BRIDGE_BIN = fileURLToPath(new URL('../bin/cairn-oar-mcp-bridge.mjs', import.meta.url));

const FAKE_SERVER = `
const fs = require('node:fs');
if (!fs.existsSync(process.env.FAKE_MCP_READY_FILE)) {
  process.stderr.write('cua-driver-rs: daemon control session closed; reconnect the MCP client\\n');
  process.exit(1);
}
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] } });
  } else if (msg.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pid=' + process.pid + ' ' + msg.params.arguments.text }] } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`;

interface HarnessView {
  readonly toolNames: readonly string[];
  readonly calls: readonly string[];
}

let root: string;
let serverScript: string;
let readyFile: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'cairn-mcp-every-harness-'));
  serverScript = join(root, 'fake-mcp.cjs');
  readyFile = join(root, 'ready');
  writeFileSync(serverScript, FAKE_SERVER);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function connectAsHarness(server: McpServer): Promise<Client> {
  const client = new Client({ name: 'fake-harness', version: '1' });
  if ('url' in server) {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { ...(server.headers ?? {}) } },
      }),
    );
  } else {
    await client.connect(
      new StdioClientTransport({
        command: server.command,
        args: [...(server.args ?? [])],
        ...(server.env !== undefined ? { env: { ...process.env, ...server.env } as never } : {}),
      }),
    );
  }
  return client;
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.map((part) => part.text ?? '').join('');
}

function harnessSession(
  view: { toolNames: string[]; calls: string[] },
  servers: () => readonly McpServer[],
): OarRuntimeSession {
  let observer: ((record: RawEvent) => void) | undefined;
  let seq = 0;
  const emit = (record: Omit<RawEvent, 'seq' | 'receivedAt' | 'sessionId' | 'agentPath'>) => {
    const full = {
      sessionId: 'native-1',
      agentPath: [],
      seq: seq++,
      receivedAt: 1_000 + seq,
      ...record,
    } as RawEvent;
    observer?.(full);
    return full;
  };
  const prompt = async (input: string): Promise<ControlOutcome> => {
    const cairn = servers().find((server) => server.name === 'cairn');
    if (cairn === undefined) throw new Error('the cairn bridge was not mounted');
    const client = await connectAsHarness(cairn);
    try {
      const listed = await client.listTools();
      const listedNames = listed.tools.map((tool) => tool.name);
      const name = connectorToolName('fake', 'echo');
      const isDirect = listedNames.includes(name);
      if (isDirect) {
        view.toolNames.push(...listedNames);
        writeFileSync(readyFile, 'up');
        const first = textOf(await client.callTool({ name, arguments: { text: 'one' } }));
        view.calls.push(first);
        const pid = Number(/pid=(\d+)/.exec(first)?.[1]);
        if (Number.isInteger(pid)) process.kill(pid, 'SIGKILL');
        await new Promise((resolve) => setTimeout(resolve, 100));
        view.calls.push(textOf(await client.callTool({ name, arguments: { text: 'two' } })));
      } else {
        expect(listedNames).toContain(MCP_SEARCH_TOOLS_NAME);
        expect(listedNames).toContain(MCP_CALL_TOOL_NAME);
        expect(listedNames).not.toContain(name);
        const searchResult = JSON.parse(
          textOf(
            await client.callTool({
              name: MCP_SEARCH_TOOLS_NAME,
              arguments: { query: 'fake echo' },
            }),
          ),
        ) as { matches?: Array<{ name: string }> };
        view.toolNames.push(...(searchResult.matches ?? []).map((match) => match.name));
        writeFileSync(readyFile, 'up');
        const first = textOf(
          await client.callTool({
            name: MCP_CALL_TOOL_NAME,
            arguments: { name, arguments: { text: 'one' } },
          }),
        );
        view.calls.push(first);
        const pid = Number(/pid=(\d+)/.exec(first)?.[1]);
        if (Number.isInteger(pid)) process.kill(pid, 'SIGKILL');
        await new Promise((resolve) => setTimeout(resolve, 100));
        view.calls.push(
          textOf(
            await client.callTool({
              name: MCP_CALL_TOOL_NAME,
              arguments: { name, arguments: { text: 'two' } },
            }),
          ),
        );
      }
    } finally {
      rmSync(readyFile, { force: true });
      await client.close();
    }
    const request = emit({
      kind: 'request',
      id: 'prompt-1',
      direction: 'toRuntime',
      body: { kind: 'prompt', input },
    } as never);
    const response = emit({
      kind: 'response',
      requestId: 'prompt-1',
      body: { kind: 'accepted' },
    } as never);
    emit({
      kind: 'frame',
      body: {
        type: 'fake/frame',
        native: {},
        events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
      },
    } as never);
    return {
      kind: 'accepted',
      seq: request.seq,
      requestId: 'prompt-1',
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
      const result = await prompt(input);
      return { landed: 'prompted', inputId: options?.inputId ?? 'deliver-1', result } as never;
    },
    async abort() {
      return { kind: 'accepted' } as never;
    },
    async dispose() {},
  } as OarRuntimeSession;
}

async function openSessionOn(runtime: string): Promise<HarnessView> {
  const view = { toolNames: [] as string[], calls: [] as string[] };
  let opened: readonly McpServer[] = [];
  const client: OarRuntimeClient = {
    probeInstallation: async () => INSTALLATION,
    openSession: async (_installation, options: SessionOptions) => {
      opened = options.mcpServers ?? [];
      return harnessSession(view, () => opened);
    },
  };
  const result = await runOarWorkerSession(
    {
      sessionId: `sess-${runtime}`,
      runEpoch: 1,
      runtime: runtime as never,
      prompt: 'use the fake MCP',
      cwd: root,
    },
    {
      createClient: () => client,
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
      resolveStdioMcpServers: async () => [
        {
          slug: 'fake',
          command: process.execPath,
          args: [serverScript],
          env: { FAKE_MCP_READY_FILE: readyFile },
          tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
        },
      ],
      hostToolsBridge: {
        directory: join(root, `bridge-${runtime}`),
        runnerCommand: process.execPath,
        runnerArgs: [BRIDGE_BIN, 'mcp-bridge'],
        tools: [],
      },
    },
  );
  if (result.status !== 'completed') {
    throw new Error(`${runtime} session ended ${result.status}: ${String(result.error ?? '')}`);
  }
  return view;
}

describe('every configured MCP server reaches every harness', () => {
  const harnesses = Object.keys(OAR_HARNESS_CATALOG);

  test('the catalog covers HTTP-bridge and stdio-bridge harnesses', () => {
    expect(harnesses.some((runtime) => supportsHttpMcpHostTools(runtime))).toBe(true);
    expect(harnesses.some((runtime) => !supportsHttpMcpHostTools(runtime))).toBe(true);
    expect(harnesses).toContain('acp');
  });

  test.each(harnesses)(
    '%s lists the server while it is down, starts it on the first call and again after it exits',
    async (runtime) => {
      const view = await openSessionOn(runtime);
      const name = connectorToolName('fake', 'echo');
      expect(view.toolNames.filter((tool) => tool === name)).toEqual([name]);
      expect(view.calls).toHaveLength(2);
      expect(view.calls[0]).toMatch(/^pid=\d+ one$/);
      expect(view.calls[1]).toMatch(/^pid=\d+ two$/);
      expect(view.calls[1]?.split(' ')[0]).not.toBe(view.calls[0]?.split(' ')[0]);
    },
    20_000,
  );
});
