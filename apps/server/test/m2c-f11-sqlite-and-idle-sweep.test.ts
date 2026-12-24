import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ComputerScreenRequest, MachineStreamEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import {
  chiefThread,
  chiefTurnUsage,
  computer,
  machine,
  pairedDevice,
  provider,
} from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { BrowserScreenGateway } from '../src/services/machines/browser-screen.js';
import { markPresence } from '../src/services/machines/machines.js';
import {
  createPairedDevice,
  pairedDeviceIdOfToken,
  revokePairedDevice,
  touchPairedDevice,
} from '../src/services/machines/paired-devices.js';
import { buildQuotaActivityQuery } from '../src/services/providers/subscription-quota.js';
import { bootServer } from './helpers.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe('F11 SQLite WAL pragmas', () => {
  test('file-backed and in-memory connections set synchronous = NORMAL and temp_store = MEMORY', () => {
    const dir = makeTestTempDir('cairn-m2c-f11-pragmas-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const fileDb = openDbWithHandle(join(dir, 'cairn.db'));
    cleanups.push(() => fileDb.close());
    expect(String(fileDb.sqlite.pragma('journal_mode', { simple: true })).toLowerCase()).toBe(
      'wal',
    );
    expect(fileDb.sqlite.pragma('synchronous', { simple: true })).toBe(1);
    expect(fileDb.sqlite.pragma('temp_store', { simple: true })).toBe(2);

    const memDb = openDbWithHandle(':memory:');
    cleanups.push(() => memDb.close());
    expect(memDb.sqlite.pragma('synchronous', { simple: true })).toBe(1);
    expect(memDb.sqlite.pragma('temp_store', { simple: true })).toBe(2);
  });
});

describe('F11 15 secondary indexes and EXPLAIN QUERY PLAN verification', () => {
  test('all 15 hot-path SQL queries use SEARCH ... USING INDEX with zero table SCAN', () => {
    const opened = openDbWithHandle(':memory:');
    cleanups.push(() => opened.close());

    const explainDetails = (sqlText: string): string[] => {
      const rows = opened.sqlite.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all() as Array<{
        detail: string;
      }>;
      return rows.map((row) => row.detail);
    };

    const cases: Array<{
      readonly label: string;
      readonly sql: string;
      readonly expectedIndex: string;
      readonly extraSubstring?: string;
    }> = [
      {
        label: 'build(todoId)',
        sql: "SELECT * FROM build WHERE todoId = 't1'",
        expectedIndex: 'build_todoId_idx',
      },
      {
        label: 'build(createdAt)',
        sql: 'SELECT * FROM build WHERE createdAt > 100 AND createdAt < 200',
        expectedIndex: 'build_createdAt_idx',
      },
      {
        label: 'todo(teamId, archivedAt)',
        sql: "SELECT * FROM todo WHERE teamId = 'team1' AND archivedAt IS NULL",
        expectedIndex: 'todo_teamId_archivedAt_idx',
      },
      {
        label: 'todo(latestBuildId)',
        sql: "SELECT * FROM todo WHERE latestBuildId = 'b1'",
        expectedIndex: 'todo_latestBuildId_idx',
      },
      {
        label: 'todo(projectId)',
        sql: "SELECT * FROM todo WHERE projectId = 'p1'",
        expectedIndex: 'todo_projectId_idx',
      },
      {
        label: 'chief_thread(teamId)',
        sql: "SELECT * FROM chief_thread WHERE teamId = 'team1'",
        expectedIndex: 'chief_thread_teamId_idx',
      },
      {
        label: 'chief_message(createdAt)',
        sql: 'SELECT * FROM chief_message WHERE createdAt > 100',
        expectedIndex: 'chief_message_createdAt_idx',
      },
      {
        label: 'chief_turn_usage(firstReportAt)',
        sql: 'SELECT * FROM chief_turn_usage WHERE firstReportAt > 100',
        expectedIndex: 'chief_turn_usage_firstReportAt_idx',
      },
      {
        label: 'coordinator_input(threadId, createdAt)',
        sql: "SELECT * FROM coordinator_input WHERE threadId = 'th1' AND createdAt > 100",
        expectedIndex: 'coordinator_input_thread_createdAt_idx',
        extraSubstring: 'createdAt>?',
      },
      {
        label: 'coordinator_input(state, kind)',
        sql: "SELECT * FROM coordinator_input WHERE state = 'pending' AND kind = 'steer'",
        expectedIndex: 'coordinator_input_state_kind_idx',
      },
      {
        label: 'notification(teamId, userId, readAt)',
        sql: "SELECT * FROM notification WHERE teamId = 'team1' AND userId = 'u1' AND readAt IS NULL",
        expectedIndex: 'notification_team_user_readAt_idx',
      },
      {
        label: 'computer(teamId, kind)',
        sql: "SELECT * FROM computer WHERE teamId = 'team1' AND kind = 'desktop'",
        expectedIndex: 'computer_team_kind_idx',
      },
      {
        label: 'computer(machineId)',
        sql: "SELECT * FROM computer WHERE machineId = 'm1'",
        expectedIndex: 'computer_machineId_idx',
      },
      {
        label: 'provider(teamId, providerId)',
        sql: "SELECT * FROM provider WHERE teamId = 'team1' AND providerId = 'openai'",
        expectedIndex: 'provider_team_providerId_idx',
      },
      {
        label: 'provider(teamId) prefix',
        sql: "SELECT * FROM provider WHERE teamId = 'team1'",
        expectedIndex: 'provider_team_providerId_idx',
      },
      {
        label: 'secret(teamId)',
        sql: "SELECT * FROM secret WHERE teamId = 'team1'",
        expectedIndex: 'secret_teamId_idx',
      },
    ];

    for (const c of cases) {
      const details = explainDetails(c.sql);
      const joined = details.join(' | ');
      expect(joined, c.label).toContain(`SEARCH `);
      expect(joined, c.label).toContain(`USING INDEX ${c.expectedIndex}`);
      expect(joined, c.label).not.toMatch(/\bSCAN\b/);
      if (c.extraSubstring !== undefined) {
        expect(joined, c.label).toContain(c.extraSubstring);
      }
    }
  });

  test('provider_team_providerId_idx is non-unique and allows multiple accounts per providerId', () => {
    const s = bootServer();
    cleanups.push(() => s.dispose());
    const now = Date.now();
    const base = {
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      api: 'openai-responses' as const,
      compat: {},
      models: [],
      createdBy: s.user.id,
      createdAt: now,
      updatedAt: now,
    };
    s.db
      .insert(provider)
      .values([
        { ...base, id: 'prov-1', label: 'Work', accountName: 'work' },
        { ...base, id: 'prov-2', label: 'Personal', accountName: 'personal' },
      ])
      .run();
    const rows = s.db.select().from(provider).where(eq(provider.providerId, 'openai')).all();
    expect(rows).toHaveLength(2);
  });

  test('quotaActivity join query drives from chief_turn_usage_firstReportAt_idx both before and after ANALYZE', () => {
    const opened = openDbWithHandle(':memory:');
    cleanups.push(() => opened.close());

    const explainQuotaPlan = (teamId: string, cutoff: number): string => {
      const { sql, params } = buildQuotaActivityQuery(opened.db, teamId, cutoff).toSQL();
      const rows = opened.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
      const details: string[] = [];
      for (const row of rows) {
        if (typeof row === 'object' && row !== null && 'detail' in row) {
          details.push(String(row.detail));
        }
      }
      return details.join(' | ');
    };

    const assertOptimalPlan = (phase: string) => {
      const plan = explainQuotaPlan('team-1', 1_000);
      expect(plan, phase).toContain(
        'SEARCH chief_turn_usage USING INDEX chief_turn_usage_firstReportAt_idx',
      );
      expect(plan, phase).toContain(
        'SEARCH chief_thread USING INDEX sqlite_autoindex_chief_thread_1',
      );
      expect(plan, phase).not.toContain('chief_thread_teamId_idx');
      expect(plan, phase).not.toContain('chief_turn_usage_thread_idx');
      expect(plan, phase).not.toMatch(/\bSCAN\b/);
    };

    assertOptimalPlan('empty pre-ANALYZE');

    for (let i = 0; i < 30; i += 1) {
      const id = `thread-${i}`;
      const teamId = i < 25 ? 'team-1' : 'team-2';
      opened.db
        .insert(chiefThread)
        .values({
          id,
          teamId,
          chiefId: id,
          userId: 'user-1',
          title: id,
          createdAt: 1,
          updatedAt: 1,
          sessionId: id,
          sessionOpenedAt: 1,
        })
        .run();
    }
    for (let i = 0; i < 600; i += 1) {
      const recent = i < 10;
      const ts = recent ? 1_000 + i : 1 + (i % 50);
      const threadIndex = recent ? (i < 8 ? i % 25 : 25 + (i % 5)) : i % 30;
      opened.db
        .insert(chiefTurnUsage)
        .values({
          stepId: `step-${i}`,
          threadId: `thread-${threadIndex}`,
          model: 'anthropic/claude-sonnet-4-6',
          createdAt: ts,
          firstReportAt: ts,
        })
        .run();
    }

    assertOptimalPlan('seeded pre-ANALYZE');
    const preRows = buildQuotaActivityQuery(opened.db, 'team-1', 1_000).all();
    expect(preRows).toHaveLength(8);

    opened.sqlite.exec('ANALYZE');

    assertOptimalPlan('seeded post-ANALYZE');
    const postRows = buildQuotaActivityQuery(opened.db, 'team-1', 1_000).all();
    expect(postRows).toEqual(preRows);
  });
});

describe('F11 paired-devices in-memory touch throttle', () => {
  test('skips SQL UPDATE inside 60 s window, updates at boundary, handles cold restart, token priming, and revocation', () => {
    const s = bootServer();
    cleanups.push(() => s.dispose());

    const created = createPairedDevice(s.db, { teamId: s.team.id, name: 'Laptop' });
    const updateSpy = vi.spyOn(s.db, 'update');

    touchPairedDevice(s.db, created.device.id, 100_000);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(
      s.db.select().from(pairedDevice).where(eq(pairedDevice.id, created.device.id)).get()
        ?.lastSeenAt,
    ).toBe(100_000);

    touchPairedDevice(s.db, created.device.id, 100_500);
    touchPairedDevice(s.db, created.device.id, 159_999);
    expect(updateSpy).toHaveBeenCalledTimes(1);

    touchPairedDevice(s.db, created.device.id, 160_000);
    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(
      s.db.select().from(pairedDevice).where(eq(pairedDevice.id, created.device.id)).get()
        ?.lastSeenAt,
    ).toBe(160_000);

    expect(revokePairedDevice(s.db, s.team.id, created.device.id)).toBe(true);

    const dir = makeTestTempDir('cairn-m2c-f11-paired-restart-');
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbFile = join(dir, 'paired.db');

    const firstHandle = openDbWithHandle(dbFile);
    firstHandle.sqlite
      .prepare("INSERT INTO team (id, name, createdAt) VALUES ('team-1', 'T1', 1)")
      .run();
    const deviceA = createPairedDevice(firstHandle.db, { teamId: 'team-1', name: 'Phone A' });
    const deviceB = createPairedDevice(firstHandle.db, { teamId: 'team-1', name: 'Phone B' });
    firstHandle.db
      .update(pairedDevice)
      .set({ lastSeenAt: 200_000 })
      .where(eq(pairedDevice.id, deviceA.device.id))
      .run();
    firstHandle.db
      .update(pairedDevice)
      .set({ lastSeenAt: 300_000 })
      .where(eq(pairedDevice.id, deviceB.device.id))
      .run();
    firstHandle.close();

    const reopened = openDbWithHandle(dbFile);
    cleanups.push(() => reopened.close());
    const coldUpdateSpy = vi.spyOn(reopened.db, 'update');

    touchPairedDevice(reopened.db, deviceA.device.id, 220_000);
    expect(coldUpdateSpy).toHaveBeenCalledTimes(1);
    expect(
      reopened.db.select().from(pairedDevice).where(eq(pairedDevice.id, deviceA.device.id)).get()
        ?.lastSeenAt,
    ).toBe(200_000);

    touchPairedDevice(reopened.db, deviceA.device.id, 250_000);
    expect(coldUpdateSpy).toHaveBeenCalledTimes(1);

    touchPairedDevice(reopened.db, deviceA.device.id, 260_000);
    expect(coldUpdateSpy).toHaveBeenCalledTimes(2);
    expect(
      reopened.db.select().from(pairedDevice).where(eq(pairedDevice.id, deviceA.device.id)).get()
        ?.lastSeenAt,
    ).toBe(260_000);

    coldUpdateSpy.mockClear();
    expect(pairedDeviceIdOfToken(reopened.db, deviceB.token, 320_000)).toBe(deviceB.device.id);
    expect(coldUpdateSpy).toHaveBeenCalledTimes(0);

    touchPairedDevice(reopened.db, deviceB.device.id, 359_999);
    expect(coldUpdateSpy).toHaveBeenCalledTimes(0);

    touchPairedDevice(reopened.db, deviceB.device.id, 360_000);
    expect(coldUpdateSpy).toHaveBeenCalledTimes(1);
    expect(
      reopened.db.select().from(pairedDevice).where(eq(pairedDevice.id, deviceB.device.id)).get()
        ?.lastSeenAt,
    ).toBe(360_000);
  });
});

describe('F11 BrowserScreenGateway idle zero-query and on-time lease expiry', () => {
  function bootDesktopGateway() {
    const s = bootServer();
    cleanups.push(() => s.dispose());
    s.db
      .insert(machine)
      .values({
        id: 'desk-m1',
        teamId: s.team.id,
        name: 'desk',
        tokenHash: hashCredential('m2c-desk-token'),
        capabilities: { mcpServers: [], skills: [] },
      })
      .run();
    const requests: ComputerScreenRequest[] = [];
    const unsub = s.machineHub.subscribeMachine(
      s.team.id,
      'desk-m1',
      (event: MachineStreamEvent) => {
        if (event.type === 'computer.screen') requests.push(event.channel);
      },
    );
    cleanups.push(unsub);
    markPresence(
      {
        db: s.db,
        box: s.secretBox,
        hub: s.hub,
        machineHub: s.machineHub,
        user: s.user,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
      },
      'desk-m1',
      { capabilities: { mcpServers: [], skills: [], desktop: { ready: true } } },
    );
    const row = s.db.select().from(computer).where(eq(computer.machineId, 'desk-m1')).get();
    if (row === undefined) throw new Error('expected desktop computer row');
    const gateway = new BrowserScreenGateway({
      db: s.db,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
    });
    cleanups.push(() => gateway.close());
    return { s, gateway, computerId: row.id, requests };
  }

  test('idle gateway performs zero SQLite queries across 10 seconds', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_750_000_000_000);
    const { s } = bootDesktopGateway();

    const selectSpy = vi.spyOn(s.db, 'select');
    vi.advanceTimersByTime(10_000);
    expect(selectSpy).toHaveBeenCalledTimes(0);
  });

  test('control lease expires exactly at 60 s with zero idle polling before or after', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_750_000_000_000);
    const { s, gateway, computerId } = bootDesktopGateway();

    const acquired = gateway.acquireControl(s.team.id, s.user.id, computerId);
    expect(acquired.controlFence).toBe(1);

    const selectSpy = vi.spyOn(s.db, 'select');
    vi.advanceTimersByTime(59_999);
    expect(selectSpy).toHaveBeenCalledTimes(0);
    expect(
      s.db.select().from(computer).where(eq(computer.id, computerId)).get()?.controlHolder,
    ).toBe('user');

    selectSpy.mockClear();
    vi.advanceTimersByTime(1);
    const expiredRow = s.db.select().from(computer).where(eq(computer.id, computerId)).get();
    expect(expiredRow?.controlHolder).toBe('none');
    expect(expiredRow?.controlLeaseId).toBeNull();
    expect(expiredRow?.controlLeaseExpiresAt).toBeNull();
    expect(expiredRow?.controlFence).toBe(2);

    selectSpy.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(selectSpy).toHaveBeenCalledTimes(0);
  });

  test('renewControl reschedules timer without premature expiry and releaseControl clears timer', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_750_000_000_000);
    const { s, gateway, computerId } = bootDesktopGateway();

    const acquired = gateway.acquireControl(s.team.id, s.user.id, computerId);
    vi.advanceTimersByTime(40_000);
    gateway.renewControl(s.team.id, s.user.id, computerId, acquired.leaseId);

    const selectSpy = vi.spyOn(s.db, 'select');
    vi.advanceTimersByTime(20_000);
    expect(selectSpy).toHaveBeenCalledTimes(0);
    expect(
      s.db.select().from(computer).where(eq(computer.id, computerId)).get()?.controlHolder,
    ).toBe('user');

    vi.advanceTimersByTime(40_000);
    expect(
      s.db.select().from(computer).where(eq(computer.id, computerId)).get()?.controlHolder,
    ).toBe('none');

    const second = gateway.acquireControl(s.team.id, s.user.id, computerId);
    gateway.releaseControl(s.team.id, s.user.id, computerId, second.leaseId);
    selectSpy.mockClear();
    vi.advanceTimersByTime(120_000);
    expect(selectSpy).toHaveBeenCalledTimes(0);
  });

  test('open channel starts 250 ms timer, revokes at pair timeout, and stops polling once empty', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_750_000_000_000);
    const { s, gateway, computerId } = bootDesktopGateway();

    gateway.open(s.team.id, s.user.id, computerId, { kind: 'view' });
    const selectSpy = vi.spyOn(s.db, 'select');
    vi.advanceTimersByTime(15_250);
    expect(selectSpy.mock.calls.length).toBeGreaterThan(0);

    selectSpy.mockClear();
    vi.advanceTimersByTime(10_000);
    expect(selectSpy).toHaveBeenCalledTimes(0);
  });

  test('pre-existing control lease in SQLite at construction expires on time', () => {
    vi.useFakeTimers();
    const base = 1_750_000_000_000;
    vi.setSystemTime(base);
    const s = bootServer();
    cleanups.push(() => s.dispose());
    s.db
      .insert(machine)
      .values({
        id: 'pre-m1',
        teamId: s.team.id,
        name: 'pre',
        tokenHash: hashCredential('pre-tok'),
        capabilities: { mcpServers: [], skills: [], desktop: { ready: true } },
      })
      .run();
    s.db
      .insert(computer)
      .values({
        id: 'pre-comp-1',
        teamId: s.team.id,
        scopeKey: 'desktop:pre-m1',
        machineId: 'pre-m1',
        kind: 'desktop',
        providerRef: 'desktop',
        state: 'running',
        controlHolder: 'user',
        controlLeaseId: 'existing-lease',
        controlLeaseExpiresAt: base + 5_000,
        controlFence: 3,
        createdAt: base,
        updatedAt: base,
      })
      .run();

    const gateway = new BrowserScreenGateway({
      db: s.db,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
    });
    cleanups.push(() => gateway.close());

    vi.advanceTimersByTime(4_999);
    expect(
      s.db.select().from(computer).where(eq(computer.id, 'pre-comp-1')).get()?.controlHolder,
    ).toBe('user');

    vi.advanceTimersByTime(1);
    const row = s.db.select().from(computer).where(eq(computer.id, 'pre-comp-1')).get();
    expect(row?.controlHolder).toBe('none');
    expect(row?.controlFence).toBe(4);
  });
});
