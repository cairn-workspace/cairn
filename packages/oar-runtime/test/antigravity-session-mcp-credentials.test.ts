import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { antigravityRuntime, type McpServer } from '@botiverse/oar';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarWorkerSession,
} from '../src/engine/adapter.js';
import { setupAdapterHostBridge } from '../src/engine/adapter-host-bridge.js';
import { oarWorkerSessionOptions } from '../src/engine/session-options.js';
import {
  buildCredentialFreeMcpServers,
  buildHostToolsBridgeMcpServer,
  type CredentialFreeStdioMcpServer,
  type HttpMcpHostToolsRuntime,
  supportsHttpMcpHostTools,
} from '../src/mcp/mcp.js';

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

/** Mirrors `@botiverse/oar`'s `hasMcpCredentials` so the contract locks the guard's exact shape. */
function credentialFields(server: McpServer): string[] {
  if ('type' in server) {
    return 'headers' in server && server.headers !== undefined ? Object.keys(server.headers) : [];
  }
  return 'env' in server && server.env !== undefined ? Object.keys(server.env) : [];
}

function assertCredentialFreeAntigravityMcp(servers: readonly McpServer[]): void {
  expect(servers.length).toBeGreaterThan(0);
  for (const server of servers) {
    expect(credentialFields(server), `MCP entry ${server.name} carries credentials`).toEqual([]);
  }
}

describe('antigravity session MCP entries are credential-free (docs/runtimes/antigravity.md#session-mcp-servers)', () => {
  it('keeps the upstream Antigravity plain-text-credential guard intact', () => {
    const reason = antigravityRuntime.refusedSessionOptions?.mcpServerCredentials;
    expect(reason).toBeDefined();
    expect(reason).toContain('env or headers');
    expect(reason).toContain('SessionOptions.env');
  });

  it('enumerates every Antigravity host-tools bridge entry and finds no env or headers', async () => {
    const dir = makeTempDir('cairn-agy-bridge-');
    const setup = await setupAdapterHostBridge({
      runtime: 'antigravity',
      input: {
        sessionId: 'sess-agy-bridge',
        runEpoch: 1,
        runtime: 'antigravity',
        cwd: dir,
        prompt: 'hello',
      },
      options: {
        append: async (batch) => ({
          sessionId: batch.sessionId,
          runEpoch: batch.runEpoch,
          accepted: batch.records.length,
          duplicates: 0,
          lastGlobalSeq: batch.records.length,
        }),
        reportStatus: async () => ({}),
        mcpServers: [{ name: 'extra-stdio', command: '/opt/cairn/extra' }],
        hostToolsBridge: {
          directory: dir,
          runnerCommand: '/opt/cairn/cairn-runner',
          serverName: 'cairn-worker',
          tools: [
            {
              name: 'echo_tool',
              inputSchema: { type: 'object', properties: {} },
              invoke: async () => 'ok',
            },
          ],
        },
      },
      getRunEpoch: () => 1,
    });
    try {
      assertCredentialFreeAntigravityMcp(setup.mcpServers);
      expect(setup.mcpServers.map((server) => server.name)).toContain('cairn-worker');
      expect(setup.mcpServers.every((server) => 'command' in server)).toBe(true);
    } finally {
      await Promise.allSettled(setup.hostToolsCleanups.map((cleanup) => cleanup()));
      await setup.hostToolsBridge?.close();
    }
  });

  it('opens an Antigravity worker session with credential-free MCP entries and runtime env in SessionOptions.env', async () => {
    const dir = makeTempDir('cairn-agy-session-');
    const seenMcpServers: McpServer[][] = [];
    const seenEnv: Array<Record<string, string | null> | undefined> = [];
    let listener: ((record: import('@botiverse/oar').RawEvent) => void) | undefined;
    const fakeSession: OarRuntimeSession = {
      id: 'agy-session-1',
      rawEvents(observer) {
        listener = observer;
        return () => {
          listener = undefined;
        };
      },
      async prompt() {
        queueMicrotask(() => {
          listener?.({
            kind: 'frame',
            seq: 0,
            receivedAt: Date.now(),
            sessionId: 'agy-session-1',
            agentPath: [],
            body: {
              type: 'assistant',
              native: null,
              events: [
                { kind: 'text_delta', text: 'ok' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ],
            },
          });
        });
        return { kind: 'accepted' };
      },
      async deliver() {
        return { landed: 'prompted', inputId: 'in-1', result: { kind: 'accepted' } };
      },
      async abort() {
        return { kind: 'accepted' };
      },
      async dispose() {},
    };
    const client: OarRuntimeClient = {
      async probeInstallation() {
        return {
          kind: 'available',
          via: 'executable',
          command: '/bin/agy',
          version: '1.6.7',
        };
      },
      async openSession(_installation, options) {
        seenMcpServers.push([...(options.mcpServers ?? [])]);
        seenEnv.push(options.env);
        return fakeSession;
      },
    };
    await runOarWorkerSession(
      {
        sessionId: 'sess-agy-worker',
        runEpoch: 1,
        runtime: 'antigravity',
        cwd: dir,
        prompt: 'hello',
        env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
      },
      {
        createClient: () => client,
        append: async (batch) => ({
          sessionId: batch.sessionId,
          runEpoch: batch.runEpoch,
          accepted: batch.records.length,
          duplicates: 0,
          lastGlobalSeq: batch.records.length,
        }),
        reportStatus: async () => ({}),
        hostToolsBridge: {
          directory: dir,
          runnerCommand: '/opt/cairn/cairn-runner',
          serverName: 'cairn-worker',
          tools: [
            {
              name: 'echo_tool',
              inputSchema: { type: 'object', properties: {} },
              invoke: async () => 'ok',
            },
          ],
        },
      },
    );
    expect(seenMcpServers.length).toBeGreaterThan(0);
    for (const servers of seenMcpServers) assertCredentialFreeAntigravityMcp(servers);
    expect(seenEnv[0]?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1');
  });
});

describe('type-level plaintext session MCP guards (#9063)', () => {
  it('enforces compile-time exclusion of antigravity from HTTP MCP and credential-bearing MCP entries', () => {
    const httpRuntimeCheck = (runtime: string): HttpMcpHostToolsRuntime | null =>
      supportsHttpMcpHostTools(runtime) ? runtime : null;
    expect(httpRuntimeCheck('antigravity')).toBeNull();
    expect(httpRuntimeCheck('claude')).toBe('claude');

    const stdioServers: CredentialFreeStdioMcpServer[] = buildCredentialFreeMcpServers([
      { name: 'cairn-worker', command: '/opt/cairn/cairn-runner', args: ['mcp-bridge'] },
    ]);
    const bridgeServer: CredentialFreeStdioMcpServer = buildHostToolsBridgeMcpServer({
      socketPath: '/tmp/cairn-agy.sock',
      runnerCommand: '/opt/cairn/cairn-runner',
    });
    const agyOpts = oarWorkerSessionOptions({ cwd: '/tmp/agy', runtime: 'antigravity' }, [
      ...stdioServers,
      bridgeServer,
    ]);
    expect(agyOpts.mcpServers).toHaveLength(2);

    const httpWithHeaders = {
      name: 'cairn-worker',
      type: 'http' as const,
      url: 'http://127.0.0.1:9999/mcp',
      headers: { Authorization: 'Bearer secret' },
    };
    const stdioWithEnv = {
      name: 'cairn-worker',
      command: '/opt/cairn/cairn-runner',
      env: { TOKEN: 'secret' },
    };
    const typeGuards = () => {
      // @ts-expect-error antigravity is a plaintext MCP config runtime and cannot be an HttpMcpHostToolsRuntime
      const badRuntime: HttpMcpHostToolsRuntime = 'antigravity';
      // @ts-expect-error HTTP MCP server with headers is rejected by CredentialFreeStdioMcpServer
      const badHttp: CredentialFreeStdioMcpServer = httpWithHeaders;
      // @ts-expect-error stdio MCP server with env is rejected by CredentialFreeStdioMcpServer
      const badEnv: CredentialFreeStdioMcpServer = stdioWithEnv;
      // @ts-expect-error antigravity session options reject credential-bearing MCP servers
      oarWorkerSessionOptions({ cwd: '/tmp/agy', runtime: 'antigravity' }, [httpWithHeaders]);
      return [badRuntime, badHttp, badEnv];
    };
    expect(typeof typeGuards).toBe('function');
  });
});
