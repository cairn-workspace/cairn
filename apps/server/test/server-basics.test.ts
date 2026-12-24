import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capabilitiesResponseSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import * as schema from '../src/db/schema.js';
import { chiefMessage, machine } from '../src/db/schema.js';
import { runGit } from '../src/lib/git.js';
import { githubBranches } from '../src/lib/github-branches.js';
import {
  type AppToken,
  githubAppTokenExpiry,
  isAppToken,
  registerAppToken,
} from '../src/lib/github-token.js';
import { newRecordId } from '../src/lib/ids.js';
import { searchMemoryEntries } from '../src/services/memory/memory.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { bootServer, insertMachine, issueApiKey, req, type TestServer } from './helpers.js';
import { seedOwnerMessage } from './owner-message.js';

const BIG_STDIN = new Uint8Array(1024 * 1024).fill(0x61);

describe('IDs, capabilities, machines, memory search, and owner checks', () => {
  let server: TestServer | undefined;
  afterEach(() => {
    server?.dispose();
    server = undefined;
  });

  test('record ids never start with a dash so they stay usable as CLI option values', () => {
    for (let i = 0; i < 5000; i++) {
      expect(newRecordId()).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{20}$/);
    }
    expect(newRecordId(1)).toMatch(/^[A-Za-z0-9]$/);
    expect(newRecordId(0)).toBe('');
  });

  test('sending to a Coordinator with no agent is a 409 carrying the coordinator-not-ready reason', async () => {
    const s = bootServer();
    const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/chief/threads`, {
      content: 'hello',
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; reason?: string };
    expect(body.reason).toBe('coordinator-not-ready');
  });

  test('shared machine factory seeds a capability report', () => {
    const s = bootServer();
    const id = insertMachine(s);
    const row = s.db.select().from(machine).where(eq(machine.id, id)).get();
    expect(row?.capabilities).toMatchObject({
      mcpServers: [],
      skills: [],
    });
  });

  test('searchMemoryEntries needs every term, case and width folded', () => {
    const entries = [
      { title: 'Deploy', content: 'Use the Queue' },
      { title: 'Other', content: 'queue only' },
    ];
    expect(searchMemoryEntries(entries, 'deploy QUEUE')).toEqual([entries[0]]);
    expect(searchMemoryEntries(entries, '   ')).toHaveLength(2);
    expect(searchMemoryEntries(entries, 'absent')).toEqual([]);
  });

  test('GET /api/capabilities returns 200 envelope and reflects githubOAuth config', async () => {
    const s = bootServer();
    const res = await req(s.app, 'GET', '/api/capabilities');
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(capabilitiesResponseSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      githubOAuth: false,
      githubDeviceInstallUrl: 'https://github.com/apps/cairnwright/installations/new',
      nativeFolderPicker: expect.any(Boolean),
    });

    const withOauth = bootServer({ oauthClient: { clientId: 'id', clientSecret: 'secret' } });
    const oauthRes = await req(withOauth.app, 'GET', '/api/capabilities');
    expect(await oauthRes.json()).toMatchObject({ githubOAuth: true });
  });

  test('a runner from before desktop-v0.1.712 gets its confinement report acknowledged', async () => {
    const s = bootServer({ claimHoldMs: 100 });
    server = s;
    const key = await issueApiKey(s);
    const call = (method: string, path: string, cred: string, body?: unknown) =>
      s.app.request(path, {
        method,
        headers: {
          'x-cairn-raw-send': '1',
          authorization: `Bearer ${cred}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    const base = { mcpServers: [], skills: [], osPlatform: 'darwin' };
    const enrolled = await call(
      'POST',
      '/api/machine/enroll',
      key,
      readyMachine({ teamId: s.team.id, name: 'pre-0.1.712', cliVersion: '0.2.3' }),
    );
    const { token } = (await enrolled.json()) as { token: string };
    const handshake = async (report: Record<string, unknown>) => {
      await call('POST', '/api/machine/presence', token, {
        cliVersion: '0.2.3',
        capabilities: { ...base, confinement: report },
      });
      const me = (await (await call('GET', '/api/machine/me', token)).json()) as {
        capabilities?: { confinement?: unknown };
      };
      return me.capabilities?.confinement;
    };

    const checking = { state: 'checking', invocation: randomUUID(), generation: 1, revision: 1 };
    expect(await handshake(checking)).toEqual(checking);
    const ready = { ...checking, state: 'ready', revision: 2 };
    expect(await handshake(ready)).toEqual(ready);
  });

  test('nothing references the tables and columns dropped with the agent layer', () => {
    expect('agent' in schema).toBe(false);
    expect('assignment' in schema.todo).toBe(false);
    expect('agentId' in schema.chief).toBe(false);
    expect('adoptedAgentIds' in schema.routingRule).toBe(false);

    const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
    const sourceFiles = (dir: string): string[] =>
      readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
        const rel = join(dir, entry.name);
        if (entry.isDirectory()) return sourceFiles(rel);
        return /\.(ts|tsx)$/.test(entry.name) ? [rel] : [];
      });
    const rawAgentTable = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+[`"']?agent[`"']?\s/i;
    const agentTableImport = /import\s*\{[^}]*\bagent\b[^}]*\}\s*from\s*'[^']*db\/schema(?:\.js)?'/;
    const agentTableMember = /\bschema\.agent\b/;
    const assignmentColumn = /\btodo\.assignment\b|\bchief\.agentId\b|\badoptedAgentIds\b/;
    const migrationBridge = 'apps/server/src/db/agent-layer-upgrade.ts';
    const offenders: string[] = [];
    for (const file of ['apps/server/src', 'apps/daemon/src', 'packages/shared/src'].flatMap(
      sourceFiles,
    )) {
      if (file === migrationBridge) continue;
      const text = readFileSync(join(root, file), 'utf8');
      for (const [name, pattern] of [
        ['raw agent table', rawAgentTable],
        ['agent table import', agentTableImport],
        ['schema.agent', agentTableMember],
        ['dropped column', assignmentColumn],
      ] as const) {
        if (pattern.test(text)) offenders.push(`${file}: ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('seedOwnerMessage timestamps and no rolling summary', () => {
  registerChiefHarness();

  afterEach(() => vi.useRealTimers());

  function seededAt(content: string): number | undefined {
    const id = seedOwnerMessage(H.s.db, H.threadId, content);
    return H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, id)).get()?.createdAt;
  }

  test('seeds inside one millisecond stay ordered and later seeds return to the clock', () => {
    const start = Date.now() + 60_000;
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    expect([seededAt('first'), seededAt('second'), seededAt('third')]).toEqual([
      start,
      start + 1,
      start + 2,
    ]);
    vi.setSystemTime(start + 10);
    expect(seededAt('after the clock moved')).toBe(start + 10);
  });
});

describe('git stdin fallback and GitHub token/branch helpers', () => {
  const leaked: Error[] = [];
  const onUncaught = (e: Error) => {
    if ((e as NodeJS.ErrnoException).code === 'EPIPE') leaked.push(e);
  };

  afterEach(() => {
    process.removeListener('uncaughtException', onUncaught);
  });

  test('subprocess exits without reading stdin -> in-flight write EPIPE does not leak', async () => {
    process.on('uncaughtException', onUncaught);
    try {
      const r = await runGit(['--version'], { stdin: BIG_STDIN });
      expect(r.code).toBe(0);
      expect(r.stdout.toString('utf8')).toContain('git version');
      await new Promise((resolve) => setImmediate(resolve));
      expect(leaked).toEqual([]);
    } finally {
      process.removeListener('uncaughtException', onUncaught);
    }
  });

  test('App token registrations retain recent entries and sweep expired entries without new registrations', () => {
    vi.useFakeTimers();
    try {
      const token = (index: number) => `fixture-app-token-${index}` as AppToken;
      const expiry = Date.now() + 61_000;
      for (let index = 0; index < 256; index++) {
        registerAppToken(token(index), expiry, (inner) => inner);
      }
      expect(isAppToken(token(0))).toBe(true);
      registerAppToken(token(256), expiry, (inner) => inner);
      expect(isAppToken(token(0))).toBe(true);
      expect(isAppToken(token(1))).toBe(false);
      expect(githubAppTokenExpiry(token(256))).toBe(expiry);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(120_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(githubAppTokenExpiry(token(256))).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test('branch listing reads every page up to the last one', async () => {
    let pages = 0;
    const result = await githubBranches(
      async (url) => {
        const listing = String(url).includes('/branches?');
        if (listing) pages += 1;
        const body =
          listing && pages <= 11
            ? Array.from({ length: 100 }, (_, index) => ({ name: `branch-${pages}-${index}` }))
            : listing
              ? []
              : { default_branch: 'main' };
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      },
      null,
      { owner: 'o', repo: 'r' },
    );
    expect(pages).toBe(12);
    expect(result.branches).toHaveLength(1100);
    expect(result.branches.at(-1)).toEqual({ name: 'branch-11-99', isDefault: false });
  });

  test('branch listing returns each branch name once when the source repeats refs', async () => {
    const result = await githubBranches(
      async (url) => {
        const body = String(url).includes('/branches?')
          ? [{ name: 'main' }, { name: 'dev' }, { name: 'main' }]
          : { default_branch: 'main' };
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      },
      null,
      { owner: 'o', repo: 'r' },
    );
    expect(result.branches).toEqual([
      { name: 'main', isDefault: true },
      { name: 'dev', isDefault: false },
    ]);
  });
});
