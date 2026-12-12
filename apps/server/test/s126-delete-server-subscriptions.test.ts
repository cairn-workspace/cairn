import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DB_TABLES, INTERNAL_ONLY_TABLES } from '@cairn/shared';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER, migrateDatabase } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { createEphemeralSecretBox } from '../src/lib/secret-box.js';
import { oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { dispatchOarWorker } from '../src/services/oar-worker-dispatch.js';
import { createProvider, openProviderKey } from '../src/services/providers.js';
import { bootServer, insertMachine, req, seedSessionRoute, type TestServer } from './helpers.js';

describe('s126: delete server-side subscription tables, routes, and credential leaks', () => {
  const servers: TestServer[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const s of servers.splice(0)) s.dispose();
    for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
  });

  it('migrates static GEMINI_API_KEY and Devin token rows into provider and drops the 3 subscription tables', () => {
    expect(DB_TABLES).not.toContain('claude_subscription');
    expect(DB_TABLES).not.toContain('devin_subscription');
    expect(DB_TABLES).not.toContain('antigravity_subscription');
    expect(INTERNAL_ONLY_TABLES).not.toContain('claude_subscription');
    expect(INTERNAL_ONLY_TABLES).not.toContain('devin_subscription');
    expect(INTERNAL_ONLY_TABLES).not.toContain('antigravity_subscription');

    const journal = JSON.parse(
      readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string; when: number }> };
    const cut = journal.entries.findIndex((e) => e.tag === '0332_delete_server_subscriptions');
    expect(cut).toBeGreaterThan(0);

    const priorFolder = makeTestTempDir('cairn-s126-prior-mig-');
    tempDirs.push(priorFolder);
    mkdirSync(join(priorFolder, 'meta'), { recursive: true });
    const priorEntries = journal.entries.slice(0, cut);
    writeFileSync(
      join(priorFolder, 'meta/_journal.json'),
      JSON.stringify({ ...journal, entries: priorEntries }, null, 2),
    );
    for (const entry of priorEntries) {
      copyFileSync(
        join(MIGRATIONS_FOLDER, `${entry.tag}.sql`),
        join(priorFolder, `${entry.tag}.sql`),
      );
    }

    const sqlite = new Database(':memory:');
    try {
      const db = drizzle(sqlite, { schema });
      migrateDatabase(db, sqlite, priorFolder);
      const box = createEphemeralSecretBox();
      sqlite
        .prepare('INSERT INTO team (id, name, createdAt) VALUES (?, ?, ?)')
        .run('team-1', 'Team One', 1);
      sqlite.prepare('INSERT INTO user (id, displayName) VALUES (?, ?)').run('user-1', 'Owner');
      sqlite
        .prepare(
          'INSERT INTO claude_subscription (id, teamId, label, tokenCipher, createdAt) VALUES (?, ?, ?, ?, ?)',
        )
        .run('c1', 'team-1', 'Claude Sub', box.seal('sk-ant-oat01-retired'), 1);
      sqlite
        .prepare(
          'INSERT INTO devin_subscription (id, teamId, label, accountName, tokenCipher, models, enabledAt, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          'd1',
          'team-1',
          'Devin Pro',
          'dev@example.com',
          box.seal('cog_test_devin_static_token_123'),
          JSON.stringify([{ id: 'swe-2', name: 'SWE-2' }]),
          10,
          1,
        );
      sqlite
        .prepare(
          'INSERT INTO antigravity_subscription (id, teamId, label, tokenCipher, models, createdAt) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run('a-host', 'team-1', 'Host Login', 'oauth-personal:runner-1', '[]', 1);
      sqlite
        .prepare(
          'INSERT INTO antigravity_subscription (id, teamId, label, tokenCipher, models, enabledAt, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          'a-key',
          'team-1',
          'Gemini Key',
          box.seal('AIzaSyTestGeminiKey1234567890'),
          JSON.stringify([{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }]),
          20,
          2,
        );

      migrateDatabase(db, sqlite, MIGRATIONS_FOLDER);

      const remainingTables = (
        sqlite.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((r) => r.name);
      expect(remainingTables).not.toContain('claude_subscription');
      expect(remainingTables).not.toContain('devin_subscription');
      expect(remainingTables).not.toContain('antigravity_subscription');

      const google = openProviderKey({ db, box }, 'team-1', 'google');
      expect(google?.apiKey).toBe('AIzaSyTestGeminiKey1234567890');
      expect(google?.row.api).toBe('google-generative-ai');

      const devin = openProviderKey({ db, box }, 'team-1', 'devin');
      expect(devin?.apiKey).toBe('cog_test_devin_static_token_123');
      expect(devin?.row.label).toBe('Devin Pro');
    } finally {
      sqlite.close();
    }
  });

  it('returns 404 on retired per-vendor subscription and server device/OAuth routes', async () => {
    const s = bootServer();
    servers.push(s);

    const retired: Array<[string, string, unknown?]> = [
      ['GET', `/api/teams/${s.team.id}/claude-subscriptions`],
      ['POST', `/api/teams/${s.team.id}/claude-subscriptions`, { label: 'x', token: 'y' }],
      ['GET', `/api/teams/${s.team.id}/devin-subscriptions`],
      ['GET', `/api/teams/${s.team.id}/antigravity-subscriptions`],
      ['POST', `/api/teams/${s.team.id}/providers/oauth/xai/device`],
      ['POST', `/api/teams/${s.team.id}/providers/oauth/openai-codex/device`],
      ['POST', `/api/teams/${s.team.id}/providers/oauth/github-copilot/authorize`],
    ];

    for (const [method, path, body] of retired) {
      const res = await req(s.app, method, path, body);
      expect(res.status, `${method} ${path} should be 404`).toBe(404);
    }
  });

  it('returns empty env (never CLAUDE_CODE_OAUTH_TOKEN) from POST /api/machine/oar/credential for claude workers', async () => {
    const s = bootServer();
    servers.push(s);
    seedSessionRoute(s, { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });

    const sqlite = (s.db as unknown as { $client: Database.Database }).$client;
    const hasLegacyClaudeTable = Boolean(
      sqlite
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'claude_subscription'",
        )
        .get(),
    );
    if (hasLegacyClaudeTable) {
      sqlite
        .prepare(
          'INSERT INTO claude_subscription (id, teamId, label, tokenCipher, enabledAt, createdAt) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          'acct_1',
          s.team.id,
          'Legacy Claude Sub',
          s.secretBox.seal('sk-ant-oat01-legacy-leak'),
          1,
          1,
        );
    }

    const machineToken = 'machine-s126-claude-cred-tok';
    const machineId = insertMachine(s, {
      name: 's126-runner',
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocol: 6,
        accounts: {
          claude: {
            activeAccountId: 'acct_1',
            accounts: [{ id: 'acct_1', label: 'Claude', state: 'signed-in', paused: false }],
          },
        },
      },
      claudeCodeReport: {
        installed: true,
        hostname: 's126-runner',
        models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
      },
    });
    s.db
      .update(schema.machine)
      .set({ tokenHash: sha256Hex(machineToken), online: true })
      .where(eq(schema.machine.id, machineId))
      .run();
    const unsub = s.machineHub.subscribeMachine(
      s.team.id,
      machineId,
      () => {},
      () => {},
    );
    try {
      const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
        machineId,
        prompt: 'check claude credential response',
        cwd: '/tmp/s126-claude-cred',
        clientMessageId: 's126-cred-1',
      });
      expect(dispatched.workerSessionId).toBeTruthy();

      const res = await s.app.request('/api/machine/oar/credential', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${machineToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          requestId: 'cred-req-s126-1',
          sessionId: dispatched.workerSessionId,
          runEpoch: 1,
        }),
      });
      expect(res.status).toBe(200);
      const payload = (await res.json()) as { env: Record<string, string> };
      expect(payload.env).toEqual({});
      expect(payload.env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    } finally {
      unsub();
    }
  });

  it('delivers devinStaticToken on POST /api/machine/presence until the runner reports a signed-in devin account', async () => {
    const s = bootServer();
    servers.push(s);
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        createdBy: s.user.id,
        body: {
          providerId: 'devin',
          label: 'Devin Static',
          baseUrl: 'https://api.cognition.ai/v1',
          api: 'openai-completions',
          authHeader: true,
          models: [{ id: 'swe-2', name: 'SWE-2' }],
          apiKey: 'cog_live_static_token',
        },
      },
    );

    const machineToken = 'machine-s126-presence-tok';
    const machineId = insertMachine(s, {
      name: 's126-devin-runner',
    });
    s.db
      .update(schema.machine)
      .set({ tokenHash: sha256Hex(machineToken), online: true })
      .where(eq(schema.machine.id, machineId))
      .run();

    const first = await s.app.request('/api/machine/presence', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        cliVersion: '0.2.0',
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            devin: {
              activeAccountId: 'system',
              accounts: [{ id: 'system', label: 'System', state: 'signed-out', paused: false }],
            },
          },
        },
      }),
    });
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as {
      installDevin?: boolean;
      devinStaticToken?: { token: string; label?: string };
    };
    expect(firstJson.installDevin).toBe(true);
    expect(firstJson.devinStaticToken).toEqual({
      token: 'cog_live_static_token',
      label: 'Devin Static',
    });

    const second = await s.app.request('/api/machine/presence', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        cliVersion: '0.2.0',
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            devin: {
              activeAccountId: 'static-devin',
              accounts: [
                { id: 'static-devin', label: 'Devin Static', state: 'signed-in', paused: false },
              ],
            },
          },
        },
      }),
    });
    expect(second.status).toBe(200);
    const secondJson = (await second.json()) as {
      devinStaticToken?: { token: string; label?: string };
    };
    expect(secondJson.devinStaticToken).toBeUndefined();
  });
});
