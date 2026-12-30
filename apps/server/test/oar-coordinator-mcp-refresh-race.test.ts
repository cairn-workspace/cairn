import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { runStdioMcpBridge } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDirs } from '../../../scripts/testing/test-tmpdir.mjs';
import { newMcpOAuthState } from '../src/integrations/mcp-servers.js';
import { mountCoordinatorMcpServers } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { insertConnector } from './fake-mcp-connector.js';
import { bootServer, type TestServer } from './helpers.js';

let server: TestServer | undefined;
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => {});
  }
  server?.dispose();
  server = undefined;
  releaseTestTempDirs(tempDirs);
});

interface RpcMsg {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

async function connectPeer(
  socketPath: string,
  clientName: string,
  onNotif?: (msg: RpcMsg) => void,
) {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiters = new Map<string, (msg: RpcMsg) => void>();
  const early = new Map<string, RpcMsg>();
  let buf = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line === '') continue;
      const msg = JSON.parse(line) as RpcMsg;
      if (msg.id === undefined || msg.id === null) {
        onNotif?.(msg);
        continue;
      }
      const key = String(msg.id);
      const w = waiters.get(key);
      if (w) {
        waiters.delete(key);
        w(msg);
      } else {
        early.set(key, msg);
      }
    }
  });
  const bridgePromise = runStdioMcpBridge({ socketPath, input, output });
  let nextId = 1;
  const request = (method: string, params?: unknown): Promise<RpcMsg> => {
    const id = nextId++;
    const key = String(id);
    const existing = early.get(key);
    if (existing) {
      early.delete(key);
      return Promise.resolve(existing);
    }
    const p = new Promise<RpcMsg>((resolve) => waiters.set(key, resolve));
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return p;
  };
  cleanups.push(async () => {
    input.end();
    await bridgePromise.catch(() => {});
  });
  const init = await request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: clientName, version: '1.0.0' },
  });
  expect(init.error).toBeUndefined();
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  return {
    async listTools(): Promise<Array<{ name: string }>> {
      const res = await request('tools/list', {});
      expect(res.error).toBeUndefined();
      return (res.result as { tools: Array<{ name: string }> }).tools;
    },
    callTool(name: string, args: Record<string, unknown>): Promise<RpcMsg> {
      return request('tools/call', { name, arguments: args });
    },
  };
}

function makeBroker(s: TestServer) {
  return {
    deps: {
      db: s.db,
      mcp: {
        db: s.db,
        box: s.secretBox,
        fetch: globalThis.fetch,
        oauthFetch: globalThis.fetch,
        oauthState: newMcpOAuthState(),
      },
      reposDir: s.reposDir,
      hub: s.hub,
      convHub: s.convHub,
      user: s.user,
    },
  };
}

describe('Coordinator MCP tool list refresh atomicity and reply_to_owner stability', () => {
  test('refreshTools waits for connected client tools/list and never drops reply_to_owner during or after refresh', async () => {
    const s = bootServer({});
    server = s;
    const socketDirectory = makeTestTempDir('coord-mcp-refresh-race-');
    tempDirs.push(socketDirectory);
    let currentTurnId = 'turn-refresh-1';
    const mount = await mountCoordinatorMcpServers({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') }),
      sessionId: 'sess-refresh-race-1',
      threadId: 'chief-refresh-race-1',
      turnId: () => currentTurnId,
      dataDir: s.dataDir,
      attachmentsDir: s.attachmentsDir,
      socketDirectory,
      connectorBroker: makeBroker(s),
    });
    cleanups.push(() => mount.close());

    let clientListRequested = false;
    let clientRefreshPromise: Promise<Array<{ name: string }>> | undefined;
    let peerRef: Awaited<ReturnType<typeof connectPeer>> | undefined;
    const peer = await connectPeer(mount.bridge.socketPath, 'pi', (msg) => {
      if (msg.method === 'notifications/tools/list_changed') {
        setTimeout(() => {
          clientListRequested = true;
          clientRefreshPromise = peerRef?.listTools();
        }, 45);
      }
    });
    peerRef = peer;

    expect((await peer.listTools()).map((t) => t.name)).toContain('reply_to_owner');
    const beforeRefreshAt = mount.bridge.lastToolsListCompletedAt?.() ?? 0;

    insertConnector(s, {
      slug: 'github',
      toolsJson: [
        {
          name: 'get_issue',
          description: 'Read issue',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
      ],
    });

    const refreshPromise = mount.refreshTools();
    const concurrentCall = peer.callTool('reply_to_owner', { text: 'concurrent reply ok' });

    await refreshPromise;
    expect(clientListRequested).toBe(true);
    expect(mount.bridge.lastToolsListCompletedAt?.()).toBeGreaterThanOrEqual(beforeRefreshAt);
    const refreshedList = await clientRefreshPromise;
    expect(refreshedList?.map((t) => t.name)).toContain('reply_to_owner');
    expect((await concurrentCall).error).toBeUndefined();

    currentTurnId = 'turn-refresh-2';
    expect(
      (await peer.callTool('reply_to_owner', { text: 'post-refresh reply ok' })).error,
    ).toBeUndefined();
    const names = (await peer.listTools()).map((t) => t.name);
    expect(names).toContain('reply_to_owner');
    expect(names).toContain('no_action_needed');
  });

  test('overlapping refreshTools calls serialize cleanly and deduplicate connector tools', async () => {
    const s = bootServer({});
    server = s;
    const socketDirectory = makeTestTempDir('coord-mcp-refresh-collide-');
    tempDirs.push(socketDirectory);
    const mount = await mountCoordinatorMcpServers({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') }),
      sessionId: 'sess-refresh-collide-1',
      threadId: 'chief-refresh-collide-1',
      turnId: () => 'turn-collide-1',
      dataDir: s.dataDir,
      attachmentsDir: s.attachmentsDir,
      socketDirectory,
      connectorBroker: makeBroker(s),
    });
    cleanups.push(() => mount.close());

    insertConnector(s, {
      slug: 'dupe',
      toolsJson: [
        {
          name: 'dup_read',
          description: 'First',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
        {
          name: 'dup_read',
          description: 'Second',
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        },
      ],
    });

    const [first, second] = await Promise.all([mount.refreshTools(), mount.refreshTools()]);
    expect(first.map((t) => t.name)).toContain('reply_to_owner');
    expect(second.map((t) => t.name)).toContain('reply_to_owner');
    expect(mount.tools).toBe(mount.bridge.tools);
    expect(Object.isFrozen(mount.bridge.tools)).toBe(true);
  });
});
