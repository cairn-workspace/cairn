import { type MachineAccountsCapabilities, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { chiefTurnUsage, machine as machineTable } from '../src/db/schema.js';
import { conditionalGet } from '../src/lib/conditional-get.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { patchMachineVendorAccount } from '../src/services/machines/machine-accounts.js';
import { normalizeAccountsForDiff } from '../src/services/machines/machine-records.js';
import { markOffline, markPresence } from '../src/services/machines/machines.js';
import {
  bootServer,
  insertMachine,
  postProject,
  req,
  runnerConfirmingAccountChanges,
  type TestServer,
} from './helpers.js';

const ETAG_RE = /^W\/"[0-9a-f]{40}"$/;
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) cleanups.pop()?.();
});

function machineDepsOf(s: TestServer) {
  return {
    db: s.db,
    box: s.secretBox,
    hub: s.hub,
    machineHub: s.machineHub,
    user: s.user,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
  };
}

function tapTeamPresence(s: TestServer) {
  const events: Array<{
    type?: string;
    machineId?: string;
    online?: boolean;
    facets?: string[];
  }> = [];
  const unsub = s.hub.subscribe(s.team.id, {
    send: async (payload: object) => {
      events.push(payload as (typeof events)[number]);
    },
  });
  cleanups.push(unsub);
  return events;
}

describe('F13 stable ETags against countdown resumeExpiresInMs', () => {
  function seedWarmChiefTurn(s: TestServer, now: number, contextTokens = 12_000) {
    const chiefRow = ensureChief(s.svc, s.team.id);
    const thread = coordinatorThreadRow(s.svc, chiefRow);
    s.db
      .insert(chiefTurnUsage)
      .values({
        stepId: `step-${now}-${contextTokens}`,
        threadId: thread.id,
        model: 'anthropic/claude-sonnet-4-6',
        input: 1000,
        output: 200,
        cacheRead: 500,
        cacheWrite: 1000,
        cacheWrite1h: 0,
        contextTokens,
        contextWindow: 200_000,
        createdAt: now,
        firstReportAt: now,
      })
      .run();
    return thread.id;
  }

  test('GET /api/teams/:id/chief returns 304 across +5 s tick, flips ETag once on expiry, and busts on real change', async () => {
    vi.useFakeTimers();
    const t0 = 1_760_000_000_000;
    vi.setSystemTime(t0);

    const s = bootServer();
    cleanups.push(() => s.dispose());
    seedWarmChiefTurn(s, t0);

    const path = `/api/teams/${s.team.id}/chief`;
    const first = await s.app.request(path);
    expect(first.status).toBe(200);
    const etag1 = first.headers.get('etag') ?? '';
    expect(etag1).toMatch(ETAG_RE);
    const body1 = (await first.json()) as {
      context: { resumeExpiresAt?: number; resumeExpiresInMs?: number } | null;
    };
    const firstExpiresIn = body1.context?.resumeExpiresInMs ?? 0;
    const expiresAt = body1.context?.resumeExpiresAt ?? 0;
    expect(firstExpiresIn).toBeGreaterThan(10_000);
    expect(expiresAt).toBeGreaterThan(t0);

    vi.advanceTimersByTime(5_000);
    const reval1 = await s.app.request(path, { headers: { 'if-none-match': etag1 } });
    expect(reval1.status).toBe(304);
    expect(reval1.headers.get('etag')).toBe(etag1);
    expect(await reval1.text()).toBe('');

    const freshWhileWarm = await s.app.request(path);
    expect(freshWhileWarm.status).toBe(200);
    expect(freshWhileWarm.headers.get('etag')).toBe(etag1);
    const bodyWarm = (await freshWhileWarm.json()) as {
      context: { resumeExpiresInMs?: number } | null;
    };
    expect(bodyWarm.context?.resumeExpiresInMs).toBe(firstExpiresIn - 5_000);

    vi.setSystemTime(expiresAt + 1_000);
    const expired = await s.app.request(path, { headers: { 'if-none-match': etag1 } });
    expect(expired.status).toBe(200);
    const etag2 = expired.headers.get('etag') ?? '';
    expect(etag2).toMatch(ETAG_RE);
    expect(etag2).not.toBe(etag1);
    const bodyExpired = (await expired.json()) as {
      context: { resumeExpiresInMs?: number } | null;
    };
    expect(bodyExpired.context?.resumeExpiresInMs).toBe(0);

    vi.advanceTimersByTime(5_000);
    const revalExpired = await s.app.request(path, { headers: { 'if-none-match': etag2 } });
    expect(revalExpired.status).toBe(304);

    seedWarmChiefTurn(s, Date.now(), 25_000);
    const mutated = await s.app.request(path, { headers: { 'if-none-match': etag2 } });
    expect(mutated.status).toBe(200);
    expect(mutated.headers.get('etag')).not.toBe(etag2);
  });

  test('GET /api/bootstrap returns 304 across +5 s tick including gzip and invalidates on state mutation', async () => {
    vi.useFakeTimers();
    const t0 = 1_760_000_000_000;
    vi.setSystemTime(t0);

    const s = bootServer();
    cleanups.push(() => s.dispose());
    seedWarmChiefTurn(s, t0);

    const path = `/api/bootstrap?teamId=${s.team.id}`;
    const first = await s.app.request(path, { headers: { 'accept-encoding': 'gzip' } });
    expect(first.status).toBe(200);
    expect(first.headers.get('content-encoding')).toBe('gzip');
    const etag1 = first.headers.get('etag') ?? '';
    expect(etag1).toMatch(ETAG_RE);
    await first.arrayBuffer();

    vi.advanceTimersByTime(5_000);
    const hitPlain = await s.app.request(path, { headers: { 'if-none-match': etag1 } });
    expect(hitPlain.status).toBe(304);

    const hitGzip = await s.app.request(path, {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': etag1 },
    });
    expect(hitGzip.status).toBe(304);

    await postProject(s.app, 'Invalidating Project');
    const mutated = await s.app.request(path, { headers: { 'if-none-match': etag1 } });
    expect(mutated.status).toBe(200);
    expect(mutated.headers.get('etag')).not.toBe(etag1);
  });

  test('conditionalGet handles >256 KiB JSON payloads and preserves string literals containing countdown key text', async () => {
    let remainingMs = 120_000;
    let literalText = 'quote "resumeExpiresInMs": 999 inside content';
    const largeBlob = 'x'.repeat(300_000);

    const app = new Hono().get(
      '/large',
      conditionalGet({ countdownJsonKeys: ['resumeExpiresInMs'] }),
      (c) =>
        c.json({
          resumeExpiresInMs: remainingMs,
          message: literalText,
          padding: largeBlob,
        }),
    );

    const res1 = await app.request('/large');
    expect(res1.status).toBe(200);
    const tag1 = res1.headers.get('etag') ?? '';
    expect(tag1).toMatch(ETAG_RE);
    await res1.text();

    remainingMs = 85_000;
    const res2 = await app.request('/large', { headers: { 'if-none-match': tag1 } });
    expect(res2.status).toBe(304);

    literalText = 'quote "resumeExpiresInMs": 123 inside content';
    const res3 = await app.request('/large', { headers: { 'if-none-match': tag1 } });
    expect(res3.status).toBe(200);
    expect(res3.headers.get('etag')).not.toBe(tag1);
  });

  test('conditionalGet ignores root empty key in volatileJsonKeys and countdownJsonKeys without returning 500', async () => {
    const app = new Hono()
      .get('/empty-volatile', conditionalGet({ volatileJsonKeys: [''] }), (c) => c.json({ a: '' }))
      .get('/empty-countdown', conditionalGet({ countdownJsonKeys: [''] }), (c) =>
        c.json({ a: '', count: 5 }),
      );

    const res1 = await app.request('/empty-volatile');
    expect(res1.status).toBe(200);
    const etag1 = res1.headers.get('etag') ?? '';
    expect(etag1).toMatch(ETAG_RE);
    expect(await res1.json()).toEqual({ a: '' });

    const hit1 = await app.request('/empty-volatile', { headers: { 'if-none-match': etag1 } });
    expect(hit1.status).toBe(304);

    const res2 = await app.request('/empty-countdown');
    expect(res2.status).toBe(200);
    const etag2 = res2.headers.get('etag') ?? '';
    expect(etag2).toMatch(ETAG_RE);
    expect(await res2.json()).toEqual({ a: '', count: 5 });

    const hit2 = await app.request('/empty-countdown', { headers: { 'if-none-match': etag2 } });
    expect(hit2.status).toBe(304);
  });
});

describe('F13 normalizeAccountsForDiff, usage.updatedAt suppression, and narrow machine_presence facets', () => {
  test('normalizeAccountsForDiff strips only usage.updatedAt without mutating source objects', () => {
    const accounts: MachineAccountsCapabilities = {
      codex: {
        activeAccountId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            label: 'Main',
            state: 'signed-in',
            paused: false,
            usage: { windows: [{ name: '5h', usedPercent: 25 }], updatedAt: 10_000 },
          },
        ],
      },
      claude: {
        activeAccountId: null,
        accounts: [],
      },
    };
    const normalized = normalizeAccountsForDiff(accounts);
    expect(Object.keys(normalized ?? {})).toEqual(['claude', 'codex']);
    expect(accounts.codex?.accounts[0]?.usage?.updatedAt).toBe(10_000);
    const sameWithNewTimestamp: MachineAccountsCapabilities = {
      claude: { activeAccountId: null, accounts: [] },
      codex: {
        activeAccountId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            label: 'Main',
            state: 'signed-in',
            paused: false,
            usage: { windows: [{ name: '5h', usedPercent: 25 }], updatedAt: 99_999 },
          },
        ],
      },
    };
    expect(JSON.stringify(normalized)).toBe(
      JSON.stringify(normalizeAccountsForDiff(sameWithNewTimestamp)),
    );
  });

  test('normalizeAccountsForDiff preserves own __proto__ and toString keys without prototype mutation and tolerates null slots or usage', () => {
    const rawAccounts: MachineAccountsCapabilities = JSON.parse(
      JSON.stringify({
        toString: { activeAccountId: null, accounts: [] },
        badNull: null,
        badShape: { activeAccountId: 'missing-accounts' },
        codex: {
          activeAccountId: 'acct-1',
          accounts: [
            {
              id: 'acct-1',
              label: 'Main',
              state: 'signed-in',
              paused: false,
              usage: null,
            },
            null,
          ],
        },
      }).replace(
        '{',
        '{"__proto__":{"activeAccountId":"p1","accounts":[{"id":"p1","label":"Proto","state":"signed-in","paused":false,"usage":{"windows":[],"updatedAt":12345}}]},',
      ),
    );

    const normalized = normalizeAccountsForDiff(rawAccounts);
    expect(normalized).not.toBeNull();
    if (normalized === null) throw new Error('expected normalized accounts object');
    expect(Object.getPrototypeOf(normalized)).toBeNull();
    expect(Object.hasOwn(normalized, '__proto__')).toBe(true);
    expect(Object.hasOwn(normalized, 'toString')).toBe(true);
    expect(Object.hasOwn(normalized, 'codex')).toBe(true);
    expect(Object.hasOwn(normalized, 'badNull')).toBe(false);
    expect(Object.hasOwn(normalized, 'badShape')).toBe(false);
    expect(Object.keys(normalized)).toEqual(['__proto__', 'codex', 'toString']);

    const serialized = JSON.stringify(normalized);
    expect(serialized).toContain('"__proto__"');
    expect(serialized).not.toContain('updatedAt');
    expect(serialized).toContain('"usage":null');
  });

  test('markPresence with only usage.updatedAt changed emits zero SSE events while persisting updated timestamp', () => {
    const s = bootServer();
    cleanups.push(() => s.dispose());

    const initialAccounts: MachineAccountsCapabilities = {
      codex: {
        activeAccountId: 'acct-1',
        accounts: [
          {
            id: 'acct-1',
            label: 'Main',
            state: 'signed-in',
            paused: false,
            usage: { windows: [{ name: '5h', usedPercent: 25 }], updatedAt: 1_000 },
          },
        ],
      },
    };

    const machineId = insertMachine(s, {
      name: 'runner-accounts',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'linux',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        accounts: initialAccounts,
      },
    });
    const events = tapTeamPresence(s);

    markPresence(machineDepsOf(s), machineId, {
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'linux',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        accounts: {
          codex: {
            activeAccountId: 'acct-1',
            accounts: [
              {
                id: 'acct-1',
                label: 'Main',
                state: 'signed-in',
                paused: false,
                usage: { windows: [{ name: '5h', usedPercent: 25 }], updatedAt: 31_000 },
              },
            ],
          },
        },
      },
    });

    expect(events.filter((ev) => ev.type === 'machine_presence')).toHaveLength(0);
    const persisted = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    expect(persisted?.capabilities?.accounts?.codex?.accounts[0]?.usage?.updatedAt).toBe(31_000);

    markPresence(machineDepsOf(s), machineId, {
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'linux',
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        accounts: {
          codex: {
            activeAccountId: 'acct-1',
            accounts: [
              {
                id: 'acct-1',
                label: 'Main',
                state: 'signed-in',
                paused: false,
                usage: { windows: [{ name: '5h', usedPercent: 30 }], updatedAt: 61_000 },
              },
            ],
          },
        },
      },
    });

    expect(events.filter((ev) => ev.type === 'machine_presence')).toEqual([
      {
        type: 'machine_presence',
        machineId,
        online: true,
        facets: ['accounts'],
        teamSeq: expect.any(Number),
      },
    ]);
  });

  test('markPresence and sibling emitters isolate all 6 facets cleanly', async () => {
    const s = bootServer();
    cleanups.push(() => s.dispose());

    const baseCaps = {
      mcpServers: [],
      skills: [],
      osPlatform: 'linux' as const,
      runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      desktop: { ready: false, reason: 'not-installed' as const },
      machineTools: [{ name: 'browser_open', inputSchema: {}, ready: false }],
      hardware: {
        cpuCores: 4,
        memoryTotalMb: 16_384,
        memoryAvailableMb: 12_000,
        loadAvg1: 0.2,
        cpuUtilization: 0.1,
        diskFreeMb: 50_000,
      },
      accounts: {
        codex: {
          activeAccountId: 'acct-1',
          accounts: [{ id: 'acct-1', label: 'A1', state: 'signed-in' as const, paused: false }],
        },
      },
    };
    const machineId = insertMachine(s, { name: 'runner-facets', capabilities: baseCaps });
    cleanups.push(runnerConfirmingAccountChanges(s, machineId).release);

    const events = tapTeamPresence(s);
    const presenceEvents = () => events.filter((ev) => ev.type === 'machine_presence');

    markPresence(machineDepsOf(s), machineId, {
      capabilities: { ...baseCaps, desktop: { ready: true } },
    });
    expect(presenceEvents().at(-1)).toEqual({
      type: 'machine_presence',
      machineId,
      online: true,
      facets: ['desktop'],
      teamSeq: expect.any(Number),
    });

    markPresence(machineDepsOf(s), machineId, {
      capabilities: {
        ...baseCaps,
        desktop: { ready: true },
        machineTools: [{ name: 'browser_open', inputSchema: {}, ready: true }],
      },
    });
    expect(presenceEvents().at(-1)).toEqual({
      type: 'machine_presence',
      machineId,
      online: true,
      facets: ['tools'],
      teamSeq: expect.any(Number),
    });

    markPresence(machineDepsOf(s), machineId, {
      capabilities: {
        ...baseCaps,
        desktop: { ready: true },
        machineTools: [{ name: 'browser_open', inputSchema: {}, ready: true }],
        hardware: {
          cpuCores: 4,
          memoryTotalMb: 16_384,
          memoryAvailableMb: 12_000,
          loadAvg1: 3.8,
          cpuUtilization: 0.95,
          diskFreeMb: 50_000,
        },
      },
    });
    expect(presenceEvents().at(-1)).toEqual({
      type: 'machine_presence',
      machineId,
      online: true,
      facets: ['strain'],
      teamSeq: expect.any(Number),
    });

    markPresence(machineDepsOf(s), machineId, {
      claudeCode: {
        installed: true,
        hostname: 'runner-facets',
        models: [],
        bin: { path: '/usr/local/bin/claude', version: '2.1.0' },
      },
    });
    expect(presenceEvents().at(-1)).toEqual({
      type: 'machine_presence',
      machineId,
      online: true,
      facets: ['runtimes'],
      teamSeq: expect.any(Number),
    });

    markPresence(machineDepsOf(s), machineId, {
      capabilities: {
        ...baseCaps,
        desktop: { ready: true },
        machineTools: [{ name: 'browser_open', inputSchema: {}, ready: true }],
        hardware: {
          cpuCores: 4,
          memoryTotalMb: 16_384,
          memoryAvailableMb: 12_000,
          loadAvg1: 3.8,
          cpuUtilization: 0.95,
          diskFreeMb: 50_000,
        },
        antigravity: { installed: true, version: '1.2.3' },
      },
    });
    expect(presenceEvents().at(-1)).toEqual({
      type: 'machine_presence',
      machineId,
      online: true,
      facets: ['runtimes'],
      teamSeq: expect.any(Number),
    });

    markOffline(machineDepsOf(s), machineId);
    expect(presenceEvents().at(-1)).toEqual({
      type: 'machine_presence',
      machineId,
      online: false,
      offlineReason: 'connection_lost',
      facets: ['online'],
      teamSeq: expect.any(Number),
    });

    markPresence(machineDepsOf(s), machineId, {
      capabilities: {
        ...baseCaps,
        desktop: { ready: false, reason: 'no-display' },
        machineTools: [{ name: 'browser_open', inputSchema: {}, ready: true }],
        hardware: {
          cpuCores: 4,
          memoryTotalMb: 16_384,
          memoryAvailableMb: 12_000,
          loadAvg1: 3.8,
          cpuUtilization: 0.95,
          diskFreeMb: 50_000,
        },
        antigravity: { installed: true, version: '1.2.3' },
        accounts: {
          codex: {
            activeAccountId: 'acct-1',
            accounts: [{ id: 'acct-1', label: 'A1-renamed', state: 'signed-in', paused: false }],
          },
        },
      },
    });
    expect(presenceEvents().at(-1)).toEqual({
      type: 'machine_presence',
      machineId,
      online: true,
      facets: ['online', 'accounts', 'desktop'],
      teamSeq: expect.any(Number),
    });

    await patchMachineVendorAccount(s.ctx, {
      teamId: s.team.id,
      machineId,
      vendor: 'codex',
      accountId: 'acct-1',
      paused: true,
    });
    expect(presenceEvents().at(-1)).toEqual({
      type: 'machine_presence',
      machineId,
      online: true,
      facets: ['accounts'],
      teamSeq: expect.any(Number),
    });

    const harnessRes = await req(s.app, 'PUT', `/api/teams/${s.team.id}/harness-versions`, {
      claude: { version: '2.1.0' },
    });
    expect(harnessRes.status).toBe(200);
    expect(presenceEvents().at(-1)).toEqual({
      type: 'machine_presence',
      machineId,
      online: true,
      facets: ['runtimes'],
      teamSeq: expect.any(Number),
    });
  });
});
