import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { runStdioMcpBridge } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { mountCoordinatorMcpServers } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, type TestServer } from './helpers.js';

let server: TestServer | null = null;

afterEach(() => {
  server?.dispose();
  server = null;
});

function createStdioPeer() {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiters = new Map<string, (message: Record<string, unknown>) => void>();
  const early = new Map<string, Record<string, unknown>>();
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line === '') continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.id === undefined || msg.id === null) continue;
      const key = String(msg.id);
      const waiter = waiters.get(key);
      if (waiter === undefined) early.set(key, msg);
      else {
        waiters.delete(key);
        waiter(msg);
      }
    }
  });
  return {
    input,
    output,
    send(message: Record<string, unknown>): void {
      input.write(`${JSON.stringify(message)}\n`);
    },
    async response(id: number | string): Promise<Record<string, unknown>> {
      const key = String(id);
      const ready = early.get(key);
      if (ready !== undefined) {
        early.delete(key);
        return ready;
      }
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no response for ${key}`)), 5_000);
        waiters.set(key, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    },
    end(): void {
      input.end();
    },
  };
}

async function initPeer(peer: ReturnType<typeof createStdioPeer>) {
  peer.send({
    jsonrpc: '2.0',
    id: 'init',
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '0.1.0' },
    },
  });
  await peer.response('init');
}

async function listResourceUris(peer: ReturnType<typeof createStdioPeer>, id: string) {
  peer.send({ jsonrpc: '2.0', id, method: 'resources/list' });
  const listed = (await peer.response(id)).result as { resources: Array<{ uri: string }> };
  return listed.resources.map((r) => r.uri);
}

async function readResourceText(peer: ReturnType<typeof createStdioPeer>, id: string, uri: string) {
  peer.send({ jsonrpc: '2.0', id, method: 'resources/read', params: { uri } });
  const doc = (await peer.response(id)).result as {
    contents: Array<{ uri: string; text: string }>;
  };
  return doc.contents[0]?.text ?? '';
}

describe('oar-coordinator skill-creator', () => {
  test('resources/list contains skill-creator and resources/read returns its markdown', async () => {
    const s = bootServer();
    server = s;
    const socketDirectory = mkdtempSync(join('/tmp', 'skill-creator-mcp-'));
    const mount = await mountCoordinatorMcpServers({
      secretBox: s.secretBox,
      db: s.db,
      store: new OarStreamStore({ db: s.db, streamsDir: s.dataDir }),
      machineHub: s.machineHub,
      user: s.user,
      dataDir: s.dataDir,
      teamId: s.team.id,
      sessionId: 'sess-skill-creator-test',
      attachmentsDir: s.dataDir,
      socketDirectory,
      turnPrompt: () => 'create a skill for me',
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: mount.bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });

    try {
      await initPeer(peer);
      const uris = await listResourceUris(peer, 'res-list');
      expect(uris).toContain('skill://skill-creator/SKILL.md');

      const text = await readResourceText(peer, 'res-read', 'skill://skill-creator/SKILL.md');
      expect(text).toContain('name: skill-creator');
      expect(text).toContain('dispatch_task');
      expect(text).not.toContain('create_skill');
      expect(text.toLowerCase()).toContain('owner');
    } finally {
      peer.end();
      await running;
      await mount.close();
      rmSync(socketDirectory, { recursive: true, force: true });
    }
  });

  test('Coordinator MCP does not expose create_skill tool and directs skill creation to dispatch_task', async () => {
    const s = bootServer();
    server = s;
    const socketDirectory = mkdtempSync(join('/tmp', 'skill-creator-mcp-'));
    const skillsDir = join(s.dataDir, 'skills');
    const mount = await mountCoordinatorMcpServers({
      secretBox: s.secretBox,
      db: s.db,
      store: new OarStreamStore({ db: s.db, streamsDir: s.dataDir }),
      machineHub: s.machineHub,
      user: s.user,
      dataDir: s.dataDir,
      skillsDir,
      teamId: s.team.id,
      sessionId: 'sess-skill-creator-removed',
      attachmentsDir: s.dataDir,
      socketDirectory,
      turnPrompt: () => 'please create a reusable skill for release notes',
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: mount.bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });

    try {
      await initPeer(peer);
      expect(mount.tools.find((t) => t.name === 'create_skill')).toBeUndefined();
      const text = await readResourceText(peer, 'res-read-guide', 'skill://skill-creator/SKILL.md');
      expect(text).toContain('dispatch_task');
      expect(text).not.toContain('Call `create_skill`');
    } finally {
      peer.end();
      await running;
      await mount.close();
      rmSync(socketDirectory, { recursive: true, force: true });
    }
  });
});
