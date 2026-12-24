import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chiefIdFormat } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import {
  mcpConnector,
  project,
  provider,
  routingRule,
  secret,
  session,
  todo,
} from '../src/db/schema.js';
import { defaultOwnerName } from '../src/db/seed.js';
import { newRecordId } from '../src/lib/ids.js';
import { bootServer } from './helpers.js';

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
  const server = bootServer({
    db,
    dataDir,
    homeDir,
    skillsDir,
    attachmentsDir,
    reposDir,
    workspacesDir,
  });
  return { ...server, root, dataDir, homeDir, skillsDir, attachmentsDir };
}

// biome-ignore lint/suspicious/noExplicitAny: test helper
async function j(res: Response): Promise<any> {
  return res.json();
}

function sqliteOf(s: { db: unknown }) {
  return (
    s.db as unknown as {
      $client: {
        prepare: (sql: string) => {
          run: (...args: unknown[]) => unknown;
          all: (...args: unknown[]) => unknown[];
        };
      };
    }
  ).$client;
}

function insertChiefConversation(s: ReturnType<typeof bootFileBacked>) {
  const chiefId = chiefIdFormat(s.user.id, s.team.id);
  const threadId = `thread-${newRecordId()}`;
  const sqlite = sqliteOf(s);
  const now = Date.now();
  sqlite
    .prepare(`INSERT OR IGNORE INTO chief (id, userId, teamId, createdAt) VALUES (?, ?, ?, ?)`)
    .run(chiefId, s.user.id, s.team.id, now);
  sqlite
    .prepare(
      `INSERT INTO chief_thread (id, chiefId, userId, teamId, title, createdAt, updatedAt, sessionRuntime, sessionId, sessionOpenedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pi', ?, ?)`,
    )
    .run(threadId, chiefId, s.user.id, s.team.id, 'hello', now, now, `ses-${newRecordId()}`, now);
  sqlite
    .prepare(
      `INSERT INTO chief_message (id, threadId, role, content, clientMessageId, createdAt)
       VALUES (?, ?, 'user', ?, ?, ?)`,
    )
    .run(newRecordId(), threadId, JSON.stringify('hello from user'), `cm-${newRecordId()}`, now);
  return { chiefId, threadId };
}

describe('host migration', () => {
  test('case A: non-empty target is refused without modifying target or deleting source', async () => {
    const source = bootFileBacked({ name: 'hm-src-a-' });
    const target = bootFileBacked({ name: 'hm-tgt-a-' });

    target.db
      .insert(project)
      .values({
        id: 'proj-target-existing',
        teamId: target.team.id,
        name: 'Existing',
      })
      .run();

    source.db
      .insert(project)
      .values({
        id: 'proj-source-keep',
        teamId: source.team.id,
        name: 'Keep me',
      })
      .run();
    mkdirSync(join(source.homeDir, 'streams'), { recursive: true });
    writeFileSync(join(source.homeDir, 'streams', 'dummy.txt'), 'keep');

    const sourceStatus = await j(
      await source.app.request('http://localhost/api/server/host-migration/status'),
    );
    expect(sourceStatus.empty).toBe(false);

    const targetStatus = await j(
      await target.app.request('http://localhost/api/server/host-migration/status'),
    );
    expect(targetStatus.empty).toBe(false);
    expect(targetStatus.reason).toBe('target_has_data');
    expect(targetStatus.counts.projects).toBeGreaterThanOrEqual(1);

    const exportRes = await source.app.request(
      'http://localhost/api/server/host-migration/export',
      { method: 'POST' },
    );
    expect(exportRes.status).toBe(200);
    const bundle = Buffer.from(await exportRes.arrayBuffer());
    const importRes = await target.app.request(
      'http://localhost/api/server/host-migration/import',
      {
        method: 'POST',
        body: bundle,
        headers: { 'content-type': 'application/octet-stream' },
      },
    );
    expect(importRes.status).toBe(409);
    const importJson = await j(importRes);
    expect(importJson.code).toBe('target_has_data');

    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: unknown) => {
      const url = String(input);
      if (url.startsWith('http://target.test')) {
        const path = url.replace('http://target.test', '');
        return target.app.request(`http://target.test${path}`, init as RequestInit);
      }
      return realFetch(input as string | URL | Request, init as RequestInit | undefined);
    }) as typeof fetch;
    try {
      const moveRes = await source.app.request('http://localhost/api/server/host-migration/move', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          targetOrigin: 'http://target.test',
          enrollLocalRunner: true,
          runnerName: '小明的 Mac',
        }),
      });
      expect(moveRes.status).toBe(200);
      const moveJson = await j(moveRes);
      expect(moveJson.moved).toBe(false);
      expect(moveJson.reason).toBe('target_has_data');
      expect(moveJson.counts.projects).toBeGreaterThanOrEqual(1);

      const targetStatusAfter = await j(
        await target.app.request('http://localhost/api/server/host-migration/status'),
      );
      expect(targetStatusAfter.empty).toBe(false);
      expect(targetStatusAfter.counts.projects).toBeGreaterThanOrEqual(1);
      const srcProj = source.db.select().from(project).all() as Array<{ id: string }>;
      expect(srcProj.find((p) => p.id === 'proj-source-keep')).toBeTruthy();
      expect(existsSync(join(source.homeDir, 'streams', 'dummy.txt'))).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('case B: empty target move/import re-encrypts credentials, enrolls runner, preserves source until explicit delete', async () => {
    const source = bootFileBacked({ name: 'hm-src-b-' });
    const target = bootFileBacked({ name: 'hm-tgt-b-' });

    source.db
      .insert(project)
      .values({ id: 'proj-1', teamId: source.team.id, name: 'Proj One' })
      .run();
    insertChiefConversation(source);

    const todoId = `todo-${newRecordId()}`;
    source.db
      .insert(todo)
      .values({
        id: todoId,
        teamId: source.team.id,
        projectId: 'proj-1',
        title: 'Task one',
        spec: '',
        phase: 'todo',
        phaseAt: Date.now(),
        seqNum: 1,
        orderIndex: 0,
        // biome-ignore lint/suspicious/noExplicitAny: test fixture
      } as any)
      .run();
    const sessionId = `ses-${newRecordId()}`;
    source.db
      .insert(session)
      .values({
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
        // biome-ignore lint/suspicious/noExplicitAny: test fixture
      } as any)
      .run();
    const streamsDir = join(source.homeDir, 'streams');
    mkdirSync(streamsDir, { recursive: true });
    writeFileSync(join(streamsDir, `${sessionId}.jsonl`), '{"type":"event"}\n');
    writeFileSync(join(streamsDir, `${sessionId}.meta.json`), JSON.stringify({ sessionId }));

    const memoryDir = join(source.dataDir, 'memory', 'teams', source.team.id, 'team');
    mkdirSync(memoryDir, { recursive: true });
    writeFileSync(join(memoryDir, 'MEMORY.md'), '# Memory\nhello\n');

    mkdirSync(join(source.skillsDir, 'my-skill'), { recursive: true });
    writeFileSync(join(source.skillsDir, 'my-skill', 'SKILL.md'), '---\nname: my-skill\n---\nhi\n');

    source.db
      .insert(routingRule)
      .values({
        id: newRecordId(),
        teamId: source.team.id,
        use: 'primary',
        provider: 'openai-compatible',
        modelId: 'gpt-test',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        // biome-ignore lint/suspicious/noExplicitAny: test fixture
      } as any)
      .run();

    const providerId = newRecordId();
    const providerKey = 'sk-source-provider-secret';
    source.db
      .insert(provider)
      .values({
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
        // biome-ignore lint/suspicious/noExplicitAny: test fixture
      } as any)
      .run();

    const secretId = newRecordId();
    source.db
      .insert(secret)
      .values({
        id: secretId,
        teamId: source.team.id,
        name: 'MY_SECRET',
        description: 'd',
        valueCipher: source.secretBox.seal('plain-secret-value'),
        delivery: 'plaintext',
        envSeal: source.secretBox.seal(JSON.stringify({ kind: 'env', env: { K: 'V' } })),
        policyRevision: 1,
        updatedAt: Date.now(),
        // biome-ignore lint/suspicious/noExplicitAny: test fixture
      } as any)
      .run();

    source.db
      .insert(mcpConnector)
      .values({
        id: newRecordId(),
        teamId: source.team.id,
        slug: 'my-connector',
        label: 'My Connector',
        transport: 'http',
        url: 'https://mcp.example.com',
        headerNames: ['Authorization'],
        valuesCipher: source.secretBox.seal(JSON.stringify({ Authorization: 'Bearer topsecret' })),
        authKind: 'static',
        authRevision: 0,
        tokenGeneration: 0,
        status: 'connected',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        // biome-ignore lint/suspicious/noExplicitAny: test fixture
      } as any)
      .run();

    const sqlite = sqliteOf(source);
    sqlite
      .prepare(
        `INSERT INTO machine (id, teamId, name, online, tokenHash, kind) VALUES (?, ?, ?, 0, ?, 'local')`,
      )
      .run(newRecordId(), source.team.id, 'source-local', 'hash123');

    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: unknown) => {
      const url = String(input);
      if (url.startsWith('http://target.test')) {
        const path = url.replace('http://target.test', '');
        return target.app.request(`http://target.test${path}`, init as RequestInit);
      }
      return realFetch(input as string | URL | Request, init as RequestInit | undefined);
    }) as typeof fetch;
    let moveJson: Record<string, unknown>;
    try {
      const moveRes = await source.app.request('http://localhost/api/server/host-migration/move', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          targetOrigin: 'http://target.test',
          enrollLocalRunner: true,
          runnerName: '小明的 Mac',
        }),
      });
      const moveText = await moveRes.clone().text();
      if (moveRes.status !== 200) console.error('MOVE FAIL', moveRes.status, moveText);
      expect(moveRes.status).toBe(200);
      moveJson = JSON.parse(moveText);
    } finally {
      globalThis.fetch = realFetch;
    }

    expect(moveJson.moved).toBe(true);
    const runner = moveJson.runner as { machineId: string; token: string; teamId: string };
    expect(runner.machineId).toBeTruthy();
    expect(runner.token).toBeTruthy();
    expect(runner.teamId).toBe(target.team.id);

    const presenceRes = await target.app.request('http://localhost/api/machine/presence', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${runner.token}`,
      },
      body: JSON.stringify({ online: true, capabilities: {} }),
    });
    expect(presenceRes.status).toBe(200);

    const targetProjects = target.db.select().from(project).all() as Array<{ id: string }>;
    expect(targetProjects.some((p) => p.id === 'proj-1')).toBe(true);
    const targetMsgs = sqliteOf(target)
      .prepare(`SELECT * FROM chief_message WHERE role='user'`)
      .all() as unknown[];
    expect(targetMsgs.length).toBeGreaterThan(0);
    const opened = await j(await target.app.request('http://localhost/api/bootstrap'));
    expect(opened.coordinatorChief).not.toBeNull();
    expect(opened.chiefThreads.length).toBeGreaterThan(0);
    const targetTodos = target.db.select().from(todo).all() as Array<{ id: string }>;
    expect(targetTodos.some((r) => r.id === todoId)).toBe(true);
    expect(existsSync(join(target.homeDir, 'streams', `${sessionId}.jsonl`))).toBe(true);
    expect(existsSync(join(target.homeDir, 'streams', `${sessionId}.meta.json`))).toBe(true);
    expect(
      readFileSync(
        join(target.dataDir, 'memory', 'teams', target.team.id, 'team', 'MEMORY.md'),
        'utf8',
      ),
    ).toContain('hello');
    expect(existsSync(join(target.skillsDir, 'my-skill', 'SKILL.md'))).toBe(true);
    const targetRules = target.db.select().from(routingRule).all() as unknown[];
    expect(targetRules.length).toBeGreaterThan(0);

    const targetProvider = (
      target.db.select().from(provider).all() as Array<{ id: string; apiKeyCipher: string | null }>
    ).find((p) => p.id === providerId);
    expect(targetProvider).toBeTruthy();
    expect(targetProvider?.apiKeyCipher).toBeTruthy();
    expect(target.secretBox.open(targetProvider?.apiKeyCipher ?? '')).toBe(providerKey);
    expect(() => source.secretBox.open(targetProvider?.apiKeyCipher ?? '')).toThrow();

    const targetSecret = (
      target.db.select().from(secret).all() as Array<{
        id: string;
        valueCipher: string | null;
        envSeal: string | null;
      }>
    ).find((r) => r.id === secretId);
    expect(targetSecret).toBeTruthy();
    expect(target.secretBox.open(targetSecret?.valueCipher ?? '')).toBe('plain-secret-value');
    expect(target.secretBox.open(targetSecret?.envSeal ?? '')).toContain('env');

    const targetConn = (
      target.db.select().from(mcpConnector).all() as Array<{
        slug: string;
        valuesCipher: string | null;
      }>
    ).find((r) => r.slug === 'my-connector');
    expect(targetConn).toBeTruthy();
    expect(JSON.parse(target.secretBox.open(targetConn?.valuesCipher ?? ''))).toEqual({
      Authorization: 'Bearer topsecret',
    });

    // source data still intact on disk before delete
    expect(existsSync(join(source.dataDir, 'server.db'))).toBe(true);
    expect(existsSync(join(source.homeDir, 'streams', `${sessionId}.jsonl`))).toBe(true);
    expect(existsSync(join(source.skillsDir, 'my-skill', 'SKILL.md'))).toBe(true);
    expect(
      existsSync(join(source.dataDir, 'memory', 'teams', source.team.id, 'team', 'MEMORY.md')),
    ).toBe(true);
    const sourceProj = source.db.select().from(project).all() as Array<{ id: string }>;
    expect(sourceProj.some((p) => p.id === 'proj-1')).toBe(true);

    const delRes = await source.app.request(
      'http://localhost/api/server/host-migration/local-data',
      {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      },
    );
    expect(delRes.status).toBe(200);
    const delJson = await j(delRes);
    expect(delJson.deleted).toBe(true);

    expect(existsSync(join(source.dataDir, 'server.db'))).toBe(false);
    expect(existsSync(join(source.homeDir, 'streams'))).toBe(false);
    expect(existsSync(join(source.skillsDir, 'my-skill', 'SKILL.md'))).toBe(false);
    expect(existsSync(join(source.dataDir, 'memory'))).toBe(false);
  });

  test('s128: move writes remote-runner/machine.json without overwriting local machine.json and honors stopLocalAfterResponse', async () => {
    const source = bootFileBacked({ name: 'host-mig-s128-src-' });
    const target = bootFileBacked({ name: 'host-mig-s128-dst-' });
    let stopScheduled = 0;
    (source.ctx as { scheduleLocalStop?: () => void }).scheduleLocalStop = () => {
      stopScheduled += 1;
    };

    const localCredPath = join(source.homeDir, 'machine.json');
    const originalLocalCred = `${JSON.stringify({
      machineId: 'local-runner-orig',
      token: 'cm_original_local_token_1234567890',
      teamId: source.team.id,
      serverUrl: 'http://127.0.0.1:8787',
    })}\n`;
    writeFileSync(localCredPath, originalLocalCred);

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('http://target.test')) {
        const reqUrl = url.replace('http://target.test', 'http://localhost');
        return target.app.request(reqUrl, init);
      }
      return origFetch(input as never, init);
    }) as typeof fetch;

    try {
      const res = await source.app.request('http://localhost/api/server/host-migration/move', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          targetOrigin: 'http://target.test',
          enrollLocalRunner: true,
          runnerName: 'Mac-mini',
          stopLocalAfterResponse: true,
        }),
      });
      expect(res.status).toBe(200);
      const body = await j(res);
      expect(body.moved).toBe(true);
      expect(body.runner?.machineId).toBeTruthy();

      // Local runner credential MUST NOT be overwritten
      expect(readFileSync(localCredPath, 'utf8')).toBe(originalLocalCred);

      // Remote runner credential MUST be written where Tauri remote mode reads it
      const remoteCredPath = join(source.homeDir, 'remote-runner', 'machine.json');
      expect(existsSync(remoteCredPath)).toBe(true);
      const remoteCred = JSON.parse(readFileSync(remoteCredPath, 'utf8'));
      expect(remoteCred).toEqual({
        machineId: body.runner.machineId,
        token: body.runner.token,
        teamId: body.runner.teamId,
        serverUrl: 'http://target.test',
      });

      // stopLocalAfterResponse MUST schedule local server stop after a successful move
      expect(stopScheduled).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
      source.dispose();
      target.dispose();
    }
  });

  test('replacing a target that has data backs it up first and keeps its own computers', async () => {
    const source = bootFileBacked({ name: 'hm-src-r-' });
    const target = bootFileBacked({ name: 'hm-tgt-r-' });
    const addProject = (s: typeof source, id: string) =>
      s.db.insert(project).values({ id, teamId: s.team.id, name: id }).run();
    addProject(source, 'proj-moving');
    addProject(target, 'proj-replaced');
    sqliteOf(target)
      .prepare(
        `INSERT INTO machine (id, teamId, name, online, kind) VALUES ('m-server', ?, 'server', 1, 'remote')`,
      )
      .run(target.team.id);
    sqliteOf(source)
      .prepare("UPDATE user SET displayName = ?, displayNameEdited = NULL, locale = 'zh'")
      .run(defaultOwnerName());
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: unknown) =>
      target.app.request(String(input), init as RequestInit)) as typeof fetch;
    try {
      const move = (replaceTargetData: boolean) =>
        source.app.request('http://localhost/api/server/host-migration/move', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            targetOrigin: 'http://target.test',
            enrollLocalRunner: true,
            runnerName: 'mac',
            replaceTargetData,
          }),
        });
      expect((await j(await move(false))).moved).toBe(false);
      expect(existsSync(join(target.dataDir, 'replaced-by-move'))).toBe(false);
      expect((await j(await move(true))).moved).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
    const names = (table: string) =>
      (sqliteOf(target).prepare(`SELECT name FROM ${table}`).all() as { name: string }[])
        .map((row) => row.name)
        .sort();
    expect(names('project')).toContain('proj-moving');
    expect(names('project')).not.toContain('proj-replaced');
    expect(names('machine')).toEqual(['mac', 'server']);
    const [owner] = sqliteOf(target).prepare('SELECT displayNameEdited FROM user').all() as {
      displayNameEdited: number;
    }[];
    expect(owner?.displayNameEdited).toBe(0);
    const seen = (await (await target.app.request('http://localhost/api/bootstrap')).json()) as {
      user: { locale: string | null };
    };
    expect(seen.user.locale).toBe('zh');

    const backups = join(target.dataDir, 'replaced-by-move');
    const [kept = ''] = readdirSync(backups);
    expect(statSync(join(backups, kept)).mode & 0o077).toBe(0);
    const restored = await target.app.request(
      'http://localhost/api/server/host-migration/import?replaceExisting=1',
      { method: 'POST', body: readFileSync(join(backups, kept)) },
    );
    expect(restored.status).toBe(200);
    expect(names('project')).toContain('proj-replaced');
    source.dispose();
    target.dispose();
  });

  test('import refuses an empty or non-archive bundle with 400 and says why', async () => {
    const target = bootServer();
    try {
      const post = (body: string) =>
        target.app.request('http://localhost/api/server/host-migration/import', {
          method: 'POST',
          body,
        });
      const empty = await post('');
      expect(empty.status).toBe(400);
      expect(((await empty.json()) as { error: string }).error).toBe('migration bundle is empty');
      const garbage = await post('not-a-tar-gz');
      expect(garbage.status).toBe(400);
      expect(((await garbage.json()) as { error: string }).error).toContain('valid tar.gz');
    } finally {
      target.dispose();
    }
  });
});
