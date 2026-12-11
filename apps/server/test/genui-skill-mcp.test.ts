import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  BUILTIN_MCP_SKILLS,
  CAIRN_MCP_SERVER_NAME,
  listBuiltinSkills,
  readBuiltinSkillResource,
  runStdioMcpBridge,
} from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import {
  COORDINATOR_CORE_TOOL_NAMES,
  mountCoordinatorMcpServers,
} from '../src/services/oar-coordinator-mcp.js';
import { COORDINATOR_PROTOCOL_PROMPT } from '../src/services/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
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

describe('genui bundled skill and unified cairn MCP resources', () => {
  test('drops custom read_skill tool and unifies Coordinator MCP server under name cairn', async () => {
    expect(COORDINATOR_CORE_TOOL_NAMES).not.toContain('read_skill');

    const s = bootServer();
    server = s;
    const socketDirectory = mkdtempSync(join('/tmp', 'genui-mcp-'));
    const mount = await mountCoordinatorMcpServers({
      secretBox: s.secretBox,
      db: s.db,
      store: new OarStreamStore({ db: s.db, streamsDir: s.dataDir }),
      machineHub: s.machineHub,
      user: s.user,
      dataDir: s.dataDir,
      teamId: s.team.id,
      sessionId: 'sess-genui-test',
      attachmentsDir: s.dataDir,
      socketDirectory,
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: mount.bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });

    try {
      expect(mount.bridge.serverName).toBe(CAIRN_MCP_SERVER_NAME);
      expect(mount.mcpServers[0]?.name).toBe('cairn');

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
      const init = await peer.response('init');
      expect(init.result).toMatchObject({
        serverInfo: { name: 'cairn' },
        capabilities: { tools: {}, resources: {} },
        instructions: expect.stringContaining('skill://genui/SKILL.md'),
      });

      peer.send({ jsonrpc: '2.0', id: 'res-list', method: 'resources/list' });
      const listed = (await peer.response('res-list')).result as {
        resources: Array<{ uri: string }>;
      };
      expect(listed.resources.map((r) => r.uri)).toEqual([
        'skill://genui/SKILL.md',
        'skill://genui/references/controls.md',
        'skill://genui/references/expressions.md',
        'skill://genui/references/layout-text.md',
        'skill://genui/references/svg.md',
        'skill://skill-creator/SKILL.md',
      ]);

      peer.send({
        jsonrpc: '2.0',
        id: 'res-read',
        method: 'resources/read',
        params: { uri: 'skill://genui/SKILL.md' },
      });
      const doc = (await peer.response('res-read')).result as {
        contents: Array<{ uri: string; text: string }>;
      };
      const skillText = doc.contents[0]?.text ?? '';
      expect(skillText).toContain('cairn.sendPrompt');
      expect(skillText).toContain('<Tabs>');
      expect(skillText).toContain('Suggested Replies');
      expect(skillText).not.toContain('read_skill');
      expect(skillText).not.toContain('lody.sendPrompt');
      expect(skillText).not.toContain('lody.*');
    } finally {
      peer.end();
      await running;
      await mount.close();
      rmSync(socketDirectory, { recursive: true, force: true });
    }
  });

  test('all reference docs load via readBuiltinSkillResource with zero lody or read_skill leaks', () => {
    const genuiSkill = BUILTIN_MCP_SKILLS.genui;
    if (!genuiSkill) {
      throw new Error('genui skill missing from BUILTIN_MCP_SKILLS');
    }
    for (const refPath of genuiSkill.referencePaths) {
      const refDoc = readBuiltinSkillResource(`skill://genui/${refPath}`);
      expect(refDoc?.path).toBe(refPath);
      expect(refDoc?.text).not.toContain('read_skill');
      expect(refDoc?.text).not.toContain('lody.sendPrompt');
      expect(refDoc?.text).not.toContain('lody.*');
      expect(refDoc?.text).not.toContain('@lody/');
    }

    expect(listBuiltinSkills()).toEqual([
      {
        name: 'genui',
        description: expect.any(String),
        entryPath: 'SKILL.md',
        referencePaths: [
          'references/controls.md',
          'references/expressions.md',
          'references/layout-text.md',
          'references/svg.md',
        ],
      },
      {
        name: 'skill-creator',
        description: expect.any(String),
        entryPath: 'SKILL.md',
        referencePaths: [],
      },
    ]);
  });

  test('COORDINATOR_PROTOCOL_PROMPT references skill://genui/SKILL.md and dispatch_task without read_skill', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('skill://genui/SKILL.md');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('dispatch_task');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('cairn.sendPrompt');
    expect(COORDINATOR_PROTOCOL_PROMPT).not.toContain('read_skill');
    expect(COORDINATOR_PROTOCOL_PROMPT).not.toContain('# GenUI Surface Authoring');
    expect(COORDINATOR_PROTOCOL_PROMPT.length).toBeLessThan(800);
  });
});
