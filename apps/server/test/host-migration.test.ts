import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import {
  chiefMessage,
  claudeSubscription,
  mcpConnector,
  project,
  provider,
  routingRule,
  secret,
  session,
  todo,
} from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { bootServer } from './helpers.js';
import { seal as sealMcpSecret } from '../src/services/mcp-server-auth.js';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';

function bootFileBacked(opts?: { name?: string }) {
  const root = makeTestTempDir(opts?.name ?? 'host-migration-');
  const dataDir = join(root, 'data');
  const homeDir = join(root, 'home');
  const skillsDir = join(root, 'skills');
  const attachmentsDir = join(root, 'attachments');
  const reposDir = join(root, 'repos');
  const workspacesDir = join(root, 'workspaces');
  for (const d of [dataDir, homeDir, skillsDir, attachmentsDir, reposDir, workspacesDir]) {
    mkdirSync(d, { recursive: true });
  }
  const { db } = openDbWithHandle(join(dataDir, 'server.db'));
  const server = bootServer({ db, dataDir, homeDir, skillsDir, attachmentsDir, reposDir, workspacesDir });
  return { ...server, root, dataDir, homeDir, skillsDir, attachmentsDir };
}

function insertChiefConversation(s: ReturnType<typeof bootFileBacked>) {
  const convId = `conv-${newRecordId()}`;
  const threadId = `thread-${newRecordId()}`;
  // chief_conversation + chief_thread rows may be required; insert minimally via SQL to avoid service coupling
  const sqlite = (s.db as any).$client as { prepare: (sql: string) => { run: (...args: unknown[]) => unknown; get: (...args: unknown[]) => any } };
  const now = Date.now();
  sqlite.prepare(
    `INSERT OR IGNORE INTO chief_conversation (id, teamId, projectId, createdAt, updatedAt) VALUES (?, ?, NULL, ?, ?)`,
  ).run(convId, s.team.id, now, now);
  sqlite.prepare(
    `INSERT OR IGNORE INTO chief_thread (id, teamId, conversationId, title, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(threadId, s.team.id, convId, 'hello', now, now);
  sqlite.prepare(
    `INSERT INTO chief_message (id, conversationId, threadId, teamId, role, content, clientMessageId, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, 'user', ?, ?, ?, ?)`,
  ).run(newRecordId(), convId, threadId, s.team.id, 'hello from user', `cm-${newRecordId()}`, now, now);
  return { convId, threadId };
}

describe('host migration', () => {
  test('case A: non-empty target is refused without modifying target or deleting source', async () => {
    const source = bootFileBacked({ name: 'hm-src-a-' });
    const target = bootFileBacked({ name: 'hm-tgt-a-' });

    // Make target non-empty with a non-research project
    target.db.insert(project).values({
      id: 'proj-target-existing',
      teamId: target.team.id,
      name: 'Existing',
    }).run();

    // also give source some data so we can verify it's not deleted
    source.db.insert(project).values({
      id: 'proj-source-keep',
      teamId: source.team.id,
      name: 'Keep me',
    }).run();
    writeFileSync(join(source.homeDir, 'streams', 'dummy.txt'), 'keep', { flag: 'w' });

    const statusRes = await source.app.request('http://localhost/api/server/host-migration/status');
    expect(statusRes.status).toBe(200);
    // source has data
    const sourceStatus = await statusRes.json() as any;
    expect(sourceStatus.empty).toBe(false);

    const targetStatusRes = await target.app.request('http://localhost/api/server/host-migration/status');
    expect(targetStatusRes.status).toBe(200);
    const targetStatus = await targetStatusRes.json() as any;
    expect(targetStatus.empty).toBe(false);
    expect(targetStatus.reason).toBe('target_has_data');
    expect(targetStatus.counts.projects).toBeGreaterThanOrEqual(1);

    // import into target should 409
    const exportRes = await source.app.request('http://localhost/api/server/host-migration/export', { method: 'POST' });
    expect(exportRes.status).toBe(200);
    const bundle = Buffer.from(await exportRes.arrayBuffer());
    const importRes = await target.app.request('http://localhost/api/server/host-migration/import', {
      method: 'POST',
      body: bundle,
      headers: { 'content-type': 'application/octet-stream' },
    });
    expect(importRes.status).toBe(409);
    const importJson = await importRes.json() as any;
    expect(importJson.code).toBe('target_has_data');

    // move on source targeting target should return 200 moved:false without modifying target or deleting source
    // We'll call move by pointing at a fake target via local fetch: easier to use the real target server by
    // invoking moveHostMigration directly? No, route takes targetOrigin URL. Instead, spin a local HTTP server.
    // Simpler: call the move route on source but give it the target as a base URL using a tiny adapter.
    // Easier approach: test the service-level effect via export/import + status already. But prompt explicitly
    // asks for POST /api/server/host-migration/move on source returning 200 moved:false.

    // Stand up a tiny local server for target using Bun/Node's fetch is not available; but we can
    // use the Hono app directly by monkey-patching global fetch for this test.
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input: any, init?: any) => {
      const url = String(input);
      if (url.startsWith('http://target.test')) {
        const path = url.replace('http://target.test', '');
        return target.app.request('http://target.test' + path, init);
      }
      return realFetch(input, init);
    };
    try {
      const moveRes = await source.app.request('http://localhost/api/server/host-migration/move', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetOrigin: 'http://target.test', enrollLocalRunner: true, runnerName: 'Local-Mac' }),
      });
      expect(moveRes.status).toBe(200);
      const moveJson = await moveRes.json() as any;
      expect(moveJson.moved).toBe(false);
      expect(moveJson.reason).toBe('target_has_data');
      expect(moveJson.counts.projects).toBeGreaterThanOrEqual(1);

      // target unchanged
      const targetStatusAfter = await (await target.app.request('http://localhost/api/server/host-migration/status')).json() as any;
      expect(targetStatusAfter.empty).toBe(false);
      expect(targetStatusAfter.counts.projects).toBeGreaterThanOrEqual(1);
      // source not deleted
      const srcProj = source.db.select().from(project).all() as any[];
      expect(srcProj.find((p: any) => p.id === 'proj-source-keep')).toBeTruthy();
      expect(existsSync(join(source.homeDir, 'streams', 'dummy.txt'))).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('case B: empty target move/import re-encrypts credentials, enrolls runner, preserves source until explicit delete', async () => {
    const source = bootFileBacked({ name: 'hm-src-b-' });
    const target = bootFileBacked({ name: 'hm-tgt-b-' });

    // populate source
    source.db.insert(project).values({ id: 'proj-1', teamId: source.team.id, name: 'Proj One' }).run();
    const { threadId } = insertChiefConversation(source);

    // task (todo + session + OAR stream files)
    const todoId = `todo-${newRecordId()}`;
    source.db.insert(todo).values({
      id: todoId,
      teamId: source.team.id,
      projectId: 'proj-1',
      name: 'Task one',
      status: 'backlog',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as any).run();
    const sessionId = `ses-${newRecordId()}`;
    source.db.insert(session).values({
      id: sessionId,
      teamId: source.team.id,
      kind: 'worker',
      runtime: 'codex',
      status: 'completed',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      dispatchLossCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as any).run();
    const streamsDir = join(source.homeDir, 'streams');
    mkdirSync(streamsDir, { recursive: true });
    writeFileSync(join(streamsDir, `${sessionId}.jsonl`), '{"type":"event"}\n');
    writeFileSync(join(streamsDir, `${sessionId}.meta.json`), JSON.stringify({ sessionId }));

    // memory file
    const memoryDir = join(source.dataDir, 'memory', 'teams', source.team.id, 'team');
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(join(memoryDir, 'MEMORY.md'), '# Memory\nhello\n');

    // custom skill
    mkdirSync(join(source.skillsDir, 'my-skill'), { recursive: true });
    writeFileSync(join(source.skillsDir, 'my-skill', 'SKILL.md'), '---\nname: my-skill\n---\nhi\n');

    // routing rule / schedule setting
    source.db.insert(routingRule).values({
      id: newRecordId(),
      teamId: source.team.id,
      use: 'primary',
      provider: 'openai-compatible',
      modelId: 'gpt-test',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as any).run();

    // provider with apiKeyCipher encrypted under source secretbox
    const providerId = newRecordId();
    const providerKey = 'sk-source-provider-secret';
    source.db.insert(provider).values({
      id: providerId,
      teamId: source.team.id,
      kind: 'custom',
      providerId: 'openai-compatible',
      label: 'Test provider',
      baseUrl: 'https://example.com/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: {},
      models: [],
      apiKeyCipher: source.secretBox.seal(providerKey),
      createdBy: source.user.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as any).run();

    // secret with envSeal
    const secretId = newRecordId();
    source.db.insert(secret).values({
      id: secretId,
      teamId: source.team.id,
      name: 'MY_SECRET',
      description: 'd',
      valueCipher: source.secretBox.seal('plain-secret-value'),
      delivery: 'plaintext',
      envSeal: source.secretBox.seal(JSON.stringify({ kind: 'env', env: { K: 'V' } })),
      policyRevision: 1,
      updatedAt: Date.now(),
    } as any).run();

    // mcp connector secret
    source.db.insert(mcpConnector).values({
      id: newRecordId(),
      teamId: source.team.id,
      slug: 'my-connector',
      label: 'My Connector',
      transport: 'http',
      url: 'https://mcp.example.com',
      headerNames: ['Authorization'],
      valuesCipher: sealMcpSecret(source.secretBox, { Authorization: 'Bearer topsecret' }),
      authKind: 'static',
      authRevision: 0,
      tokenGeneration: 0,
      status: 'connected',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as any).run();

    // local machine row
    const sqlite = (source.db as any).$client as { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } };
    sqlite.prepare(`INSERT INTO machine (id, teamId, name, online, tokenHash, kind, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, 'local', ?, ?)`)
      .run(newRecordId(), source.team.id, 'source-local', 'hash123', Date.now(), Date.now());

    // host CLI subscription row (claude_subscription / devin_subscription)
    source.db.insert(claudeSubscription).values({
      id: newRecordId(),
      teamId: source.team.id,
      label: 'Claude',
      tokenCipher: source.secretBox.seal('claude-token'),
      createdAt: Date.now(),
    } as any).run();

    // perform move via fetch mock
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input: any, init?: any) => {
      const url = String(input);
      if (url.startsWith('http://target.test')) {
        const path = url.replace('http://target.test', '');
        return target.app.request('http://target.test' + path, init);
      }
      return realFetch(input, init);
    };
    let moveJson: any;
    try {
      const moveRes = await source.app.request('http://localhost/api/server/host-migration/move', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targetOrigin: 'http://target.test', enrollLocalRunner: true, runnerName: 'Local-Mac' }),
      });
      expect(moveRes.status).toBe(200);
      moveJson = await moveRes.json();
    } finally {
      globalThis.fetch = realFetch;
    }

    expect(moveJson.moved).toBe(true);
    expect(moveJson.runner).toBeTruthy();
    expect(moveJson.runner.machineId).toBeTruthy();
    expect(moveJson.runner.token).toBeTruthy();
    expect(moveJson.runner.teamId).toBe(target.team.id);

    // runner token works against target presence
    const presenceRes = await target.app.request('http://localhost/api/machine/presence', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${moveJson.runner.token}`,
      },
      body: JSON.stringify({ online: true, capabilities: {} }),
    });
    expect(presenceRes.status).toBe(200);

    // Target has migrated data
    const targetProjects = target.db.select().from(project).all();
    expect(targetProjects.some((p: any) => p.id === 'proj-1')).toBe(true);
    const targetMsgs = (target.db as any).$client.prepare(`SELECT * FROM chief_message WHERE role='user'`).all();
    expect(targetMsgs.length).toBeGreaterThan(0);
    const targetTodos = target.db.select().from(todo).all();
    expect(targetTodos.some((t: any) => t.id === todoId)).toBe(true);
    expect(existsSync(join(target.homeDir, 'streams', `${sessionId}.jsonl`))).toBe(true);
    expect(existsSync(join(target.homeDir, 'streams', `${sessionId}.meta.json`))).toBe(true);
    expect(readFileSync(join(target.dataDir, 'memory', 'teams', target.team.id, 'team', 'MEMORY.md'), 'utf8')).toContain('hello');
    expect(existsSync(join(target.skillsDir, 'my-skill', 'SKILL.md'))).toBe(true);
    const targetRules = target.db.select().from(routingRule).all();
    expect(targetRules.length).toBeGreaterThan(0);

    // re-encrypted provider key readable with target secretBox
    const targetProvider = target.db.select().from(provider).all().find((p: any) => p.id === providerId) as any;
    expect(targetProvider).toBeTruthy();
    expect(targetProvider.apiKeyCipher).toBeTruthy();
    expect(target.secretBox.open(targetProvider.apiKeyCipher)).toBe(providerKey);
    // and NOT openable with source secretbox? (different keys) - optional sanity
    expect(() => source.secretBox.open(targetProvider.apiKeyCipher)).toThrow();

    // secret
    const targetSecret = target.db.select().from(secret).all().find((s: any) => s.id === secretId) as any;
    expect(targetSecret).toBeTruthy();
    expect(target.secretBox.open(targetSecret.valueCipher)).toBe('plain-secret-value');
    expect(target.secretBox.open(targetSecret.envSeal)).toContain('env');

    // mcp connector
    const targetConn = target.db.select().from(mcpConnector).all().find((c: any) => c.slug === 'my-connector') as any;
    expect(targetConn).toBeTruthy();
    expect(targetConn.valuesCipher).toBeTruthy();
    // opened with target secretbox (sealMcpSecret/openMcpSecret format) - just ensure target can open
    const { open: openMcpSecret } = await import('../src/services/mcp-server-auth.js');
    expect(openMcpSecret(target.secretBox, targetConn.valuesCipher)).toEqual({ Authorization: 'Bearer topsecret' });

    // source data still intact on disk before delete
    expect(existsSync(join(source.dataDir, 'server.db'))).toBe(true);
    expect(existsSync(join(source.homeDir, 'streams', `${sessionId}.jsonl`))).toBe(true);
    expect(existsSync(join(source.skillsDir, 'my-skill', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(source.dataDir, 'memory', 'teams', source.team.id, 'team', 'MEMORY.md'))).toBe(true);
    const sourceProj = source.db.select().from(project).all();
    expect(sourceProj.some((p: any) => p.id === 'proj-1')).toBe(true);

    // delete local data
    const delRes = await source.app.request('http://localhost/api/server/host-migration/local-data', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    expect(delRes.status).toBe(200);
    const delJson = await delRes.json() as any;
    expect(delJson.deleted).toBe(true);

    expect(existsSync(join(source.dataDir, 'server.db'))).toBe(false);
    expect(existsSync(join(source.homeDir, 'streams'))).toBe(false);
    expect(existsSync(join(source.skillsDir, 'my-skill', 'SKILL.md'))).toBe(false);
    expect(existsSync(join(source.dataDir, 'memory'))).toBe(false);
  });
});
