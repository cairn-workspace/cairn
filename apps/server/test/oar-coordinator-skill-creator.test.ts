import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { runStdioMcpBridge } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { skillAudit } from '../src/db/schema.js';
import { mountCoordinatorMcpServers } from '../src/services/oar-coordinator-mcp.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { FOREGROUND_SKILL_CREATOR_ID } from '../src/services/skills.js';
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
      expect(text).toContain('create_skill');
      expect(text.toLowerCase()).toContain('owner');
    } finally {
      peer.end();
      await running;
      await mount.close();
      rmSync(socketDirectory, { recursive: true, force: true });
    }
  });

  test('create_skill on owner-requested trusted user turn writes skill and serves it dynamically', async () => {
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
      sessionId: 'sess-skill-creator-create',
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
      const tool = mount.tools.find((t) => t.name === 'create_skill');
      expect(tool).toBeDefined();

      const result = (await tool!.invoke({
        name: 'release-notes',
        description: 'Draft release notes.',
        content:
          '---\nname: release-notes\ndescription: Draft release notes.\n---\n\n# Release Notes\n',
      })) as { ok: boolean; skillId: string; uri: string };

      expect(result.ok).toBe(true);
      expect(result.skillId).toBe('release-notes');
      expect(result.uri).toBe('skill://release-notes/SKILL.md');

      const skillPath = join(skillsDir, 'release-notes', 'SKILL.md');
      expect(existsSync(skillPath)).toBe(true);
      expect(readFileSync(skillPath, 'utf8')).toContain('# Release Notes');

      const audits = s.db.select().from(skillAudit).all();
      expect(audits).toEqual([
        expect.objectContaining({
          skillId: 'release-notes',
          actorType: 'member',
          actorId: s.user.id,
          action: 'create',
        }),
      ]);

      // dynamic resources/list serves the created skill
      const uris = await listResourceUris(peer, 'res-after');
      expect(uris).toContain('skill://release-notes/SKILL.md');
      const text = await readResourceText(
        peer,
        'res-read-created',
        'skill://release-notes/SKILL.md',
      );
      expect(text).toContain('Draft release notes.');

      // sanity: creator id is the foreground skill creator
      expect(result).toMatchObject({ creator: FOREGROUND_SKILL_CREATOR_ID });
    } finally {
      peer.end();
      await running;
      await mount.close();
      rmSync(socketDirectory, { recursive: true, force: true });
    }
  });

  test('create_skill refuses non-owner/untrusted/background wake/automation turns and writes nothing', async () => {
    const s = bootServer();
    server = s;
    const skillsDir = join(s.dataDir, 'skills');

    const cases: Array<{
      name: string;
      turnPrompt: () => string | null;
      user?: TestServer['user'];
    }> = [
      { name: 'background wake', turnPrompt: () => '[wake:gate] build finished' },
      { name: 'automation wake', turnPrompt: () => '[wake:cron] scheduled automation run' },
      {
        name: 'untrusted mail wake',
        turnPrompt: () => '[wake:inbound] provenance=mail:msg-1\nFrom: attacker',
      },
      { name: 'non-owner (no user)', turnPrompt: () => 'please create a skill', user: undefined },
    ];

    for (const c of cases) {
      const socketDirectory = mkdtempSync(join('/tmp', 'skill-creator-deny-'));
      const mount = await mountCoordinatorMcpServers({
        secretBox: s.secretBox,
        db: s.db,
        store: new OarStreamStore({ db: s.db, streamsDir: s.dataDir }),
        machineHub: s.machineHub,
        ...(c.user !== undefined ? { user: c.user } : {}),
        dataDir: s.dataDir,
        skillsDir,
        teamId: s.team.id,
        sessionId: `sess-skill-creator-deny-${c.name}`,
        attachmentsDir: s.dataDir,
        socketDirectory,
        turnPrompt: c.turnPrompt,
      });
      try {
        const tool = mount.tools.find((t) => t.name === 'create_skill');
        expect(tool, `missing create_skill for case ${c.name}`).toBeDefined();
        await expect(
          tool!.invoke({
            name: 'blocked-skill',
            description: 'Should not be created.',
            content: '---\nname: blocked-skill\ndescription: Should not be created.\n---\n\n# No\n',
          }),
        ).rejects.toThrow();

        expect(existsSync(join(skillsDir, 'blocked-skill', 'SKILL.md'))).toBe(false);
        expect(s.db.select().from(skillAudit).all()).toEqual([]);
      } finally {
        await mount.close();
        rmSync(socketDirectory, { recursive: true, force: true });
      }
    }
  });
});
