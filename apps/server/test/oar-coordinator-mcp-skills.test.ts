import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  CAIRN_MCP_SERVER_NAME,
  runStdioMcpBridge,
} from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDirs } from '../../../scripts/test-tmpdir.mjs';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { mountCoordinatorMcpServers } from '../src/services/oar-coordinator-mcp.js';
import { bootServer, req, type TestServer } from './helpers.js';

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

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

async function connectBridgePeer(socketPath: string, clientName: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiters = new Map<string, (msg: JsonRpcMessage) => void>();
  const early = new Map<string, JsonRpcMessage>();
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line === '') continue;
      const msg = JSON.parse(line) as JsonRpcMessage;
      if (msg.id === undefined || msg.id === null) continue;
      const key = String(msg.id);
      const waiter = waiters.get(key);
      if (waiter) {
        waiters.delete(key);
        waiter(msg);
      } else {
        early.set(key, msg);
      }
    }
  });

  const bridgePromise = runStdioMcpBridge({ socketPath, input, output });
  let nextId = 1;
  const request = (method: string, params?: unknown): Promise<JsonRpcMessage> => {
    const id = nextId++;
    const key = String(id);
    const existing = early.get(key);
    if (existing) {
      early.delete(key);
      return Promise.resolve(existing);
    }
    const p = new Promise<JsonRpcMessage>((resolve) => {
      waiters.set(key, resolve);
    });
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
    async listResources(): Promise<{ resources: Array<{ uri: string; name?: string; description?: string; mimeType?: string }> }> {
      const res = await request('resources/list', {});
      expect(res.error).toBeUndefined();
      return res.result as { resources: Array<{ uri: string; name?: string; description?: string; mimeType?: string }> };
    },
    async readResource(uri: string): Promise<{ contents: Array<{ uri: string; mimeType?: string; text?: string }> }> {
      const res = await request('resources/read', { uri });
      expect(res.error).toBeUndefined();
      return res.result as { contents: Array<{ uri: string; mimeType?: string; text?: string }> };
    },
  };
}

describe('Coordinator MCP bridge serves team skills as resources', () => {
  test('resources/list and resources/read include team skills after creation', async () => {
    server = bootServer();
    const s = server;

    // Create a skill via API
    const skillMd = `---\nname: my-skill\ndescription: my skill desc\n---\nHello from my-skill\n`;
    const extraMd = `Extra ref content\n`;
    const res = await req(s.app, 'POST', '/api/skills', {
      name: 'my-skill',
      description: 'my skill desc',
      files: [
        { path: 'SKILL.md', content: skillMd },
        { path: 'references/extra.md', content: extraMd },
      ],
    });
    expect(res.status).toBe(201);

    const dir = makeTestTempDir('coord-skill-');
    tempDirs.push(dir);
    const store = new OarStreamStore({ db: s.db, streamsDir: join(dir, 'streams') });
    const mount = await mountCoordinatorMcpServers({
      db: s.db,
      store,
      machineHub: {
        connectionId: () => undefined,
        isConnected: () => false,
        onDisconnect: () => () => {},
        sendToMachine: () => false,
      },
      secretBox: s.secretBox,
      teamId: s.team.id,
      sessionId: 'sess-skill-1',
      threadId: 'thread-skill-1',
      attachmentsDir: join(dir, 'attachments'),
      reposDir: s.reposDir,
      skillsDir: s.skillsDir,
      socketDirectory: join(dir, 'sock'),
    });
    cleanups.push(() => mount.close());

    const peer = await connectBridgePeer(mount.bridge.socketPath, 'test-client');
    const listed = await peer.listResources();
    const uris = listed.resources.map((r) => r.uri);
    // includes genui builtin
    expect(uris).toContain('skill://genui/SKILL.md');
    // includes team skill SKILL.md
    expect(uris).toContain('skill://my-skill/SKILL.md');
    // includes extra reference file
    expect(uris).toContain('skill://my-skill/references/extra.md');

    const read = await peer.readResource('skill://my-skill/SKILL.md');
    expect(read.contents[0]?.mimeType).toBe('text/markdown');
    expect(read.contents[0]?.text).toBe(skillMd);
  });
});
