import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chiefDigestThreadId, chiefMemoryThreadId, connectorToolName } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  mcpConnector as mcpConnectorTable,
  project as projectTable,
  user as userTable,
} from '../src/db/schema.js';
import {
  buildCoordinatorDiagnostics,
  type CoordinatorDiagnostics,
} from '../src/services/coordinator/coordinator-diagnostics.js';
import { readServerVersionInfo } from '../src/services/system/server-version.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

let server: TestServer | null = null;
const tempDirs: string[] = [];

afterEach(() => {
  server?.dispose();
  server = null;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) releaseTestTempDir(dir);
  }
});

function makeTempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function insertMainChief(
  s: TestServer,
  opts: {
    chiefId?: string;
    threadId?: string;
    userId?: string;
    projectId?: string | null;
    updatedAt?: number;
    archivedAt?: number | null;
  } = {},
): string {
  const chiefId = opts.chiefId ?? `chief-${s.user.id}-${s.team.id}`;
  const threadId = opts.threadId ?? 'chief-thread-main';
  const userId = opts.userId ?? s.user.id;
  const now = opts.updatedAt ?? 1_000;
  const existingChief = s.db.select().from(chiefTable).where(eq(chiefTable.id, chiefId)).get();
  if (existingChief === undefined) {
    s.db
      .insert(chiefTable)
      .values({ id: chiefId, userId, teamId: s.team.id, createdAt: now })
      .run();
  }
  s.db
    .insert(chiefThreadTable)
    .values({
      id: threadId,
      chiefId,
      userId,
      teamId: s.team.id,
      projectId: opts.projectId ?? null,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
      archivedAt: opts.archivedAt ?? null,
    })
    .run();
  return threadId;
}

function connectMachine(s: TestServer, machineId: string): () => void {
  return s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
}

describe('coordinator diagnostics', () => {
  test('reports the real offered core and machine tool list plus per-machine tool readiness over HTTP', async () => {
    const dir = makeTempDir('diag-deploy-');
    const deployRecordPath = join(dir, 'deploy.json');
    const deployRecord = {
      sha: 'abcdef1234567890abcdef1234567890abcdef12',
      previous: '0123456789abcdef0123456789abcdef01234567',
      result: 'ok' as const,
      failed: '',
      snapshot: 'snap-diag',
      at: '2026-11-27T10:00:00Z',
      host: 'macmini',
    };
    writeFileSync(deployRecordPath, JSON.stringify(deployRecord));

    const s = bootServer({ deployRecordPath });
    server = s;
    const threadId = insertMainChief(s);
    const macId = insertMachine(s, {
      name: 'owners-mac',
      capabilities: {
        mcpServers: ['filesystem'],
        skills: ['verify'],
        machineTools: [
          {
            name: 'browser_navigate',
            description: 'Open a URL.',
            inputSchema: { type: 'object' },
            ready: true,
          },
          {
            name: 'browser_snapshot',
            description: 'Read the page.',
            inputSchema: { type: 'object' },
            ready: false,
            unavailableReason: 'Chrome is not installed on this computer',
          },
        ],
      },
    });
    s.db
      .update(machineTable)
      .set({ kind: 'local', online: true, latestCliVersion: '0.5.0' })
      .where(eq(machineTable.id, macId))
      .run();
    const release = connectMachine(s, macId);
    const retiredId = insertMachine(s, { name: 'retired-mac' });
    s.db.update(machineTable).set({ retiredAt: 500 }).where(eq(machineTable.id, retiredId)).run();

    s.db
      .insert(mcpConnectorTable)
      .values({
        id: 'conn-1',
        teamId: s.team.id,
        slug: 'linear',
        label: 'Linear',
        transport: 'http',
        url: 'https://mcp.example.com/linear',
        headerNames: [],
        authKind: 'none',
        status: 'connected',
        toolCount: 1,
        toolsJson: [
          { name: 'list_issues', description: 'List issues', inputSchema: { type: 'object' } },
        ],
        createdAt: 100,
        updatedAt: 100,
      })
      .run();

    try {
      const res = await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as CoordinatorDiagnostics;
      expect(body.deploy).toEqual(deployRecord);
      expect(body.serverVersion).toEqual(readServerVersionInfo({ deployRecordPath }));
      expect(body.threadId).toBe(threadId);
      expect(body.coordinator.coreToolsPresent).toBe(true);
      expect(body.coordinator.missingCoreTools).toEqual([]);
      expect(body.coordinator.offeredTools).toContain('dispatch_task');
      expect(body.coordinator.offeredTools).not.toContain('machine_browser_navigate');
      expect(body.coordinator.offeredTools).not.toContain('machine_browser_snapshot');
      expect(body.coordinator.offeredTools).not.toContain('attach_file');
      expect(body.coordinator.offeredTools).not.toContain('create_skill');
      expect(body.coordinator.offeredTools).not.toContain(
        connectorToolName('linear', 'list_issues'),
      );
      expect(body.coordinator.offeredToolCount).toBe(body.coordinator.offeredTools.length);
      expect(body.coordinator.offeredTools).toEqual([...body.coordinator.offeredTools].sort());
      expect(body.coordinator).not.toHaveProperty('groups');
      expect(body.coordinator).not.toHaveProperty('ownComputerReady');
      expect(body.coordinator).not.toHaveProperty('ownComputerReason');
      expect(body.machines).toHaveLength(1);
      expect(body.machines[0]).toEqual({
        id: macId,
        name: 'owners-mac',
        kind: 'local',
        online: true,
        hubConnected: true,
        latestCliVersion: '0.5.0',
        capabilities: {
          tools: [
            { name: 'browser_navigate', ready: true },
            {
              name: 'browser_snapshot',
              ready: false,
              unavailableReason: 'Chrome is not installed on this computer',
            },
          ],
          mcpServers: ['filesystem'],
          skills: ['verify'],
        },
      });
      expect(body.machines[0]?.capabilities).not.toHaveProperty('computer');
      expect(body.machines[0]?.capabilities).not.toHaveProperty('ownComputer');
    } finally {
      release();
    }
  });

  test('coreToolsPresent is true on a team with no machine tools', () => {
    const s = bootServer();
    server = s;
    insertMainChief(s);
    const diag = buildCoordinatorDiagnostics(
      { db: s.db, machineHub: s.machineHub, user: s.user },
      s.team.id,
    );
    expect(diag.coordinator.coreToolsPresent).toBe(true);
    expect(diag.coordinator.missingCoreTools).toEqual([]);
    expect(diag.coordinator.offeredTools.some((name) => name.startsWith('machine_'))).toBe(false);
    expect('lastModelRequest' in diag.coordinator).toBe(false);

    const withLastReq = buildCoordinatorDiagnostics(
      { db: s.db, machineHub: s.machineHub, user: s.user, lastModelRequest: null },
      s.team.id,
    );
    expect('lastModelRequest' in withLastReq.coordinator).toBe(true);
    expect(withLastReq.coordinator.lastModelRequest).toBeNull();
  });

  test('does not hydrate uncached connected HTTP connectors in diagnostics snapshot', () => {
    const s = bootServer();
    server = s;
    insertMainChief(s);
    s.db
      .insert(mcpConnectorTable)
      .values({
        id: 'conn-null',
        teamId: s.team.id,
        slug: 'notion',
        label: 'Notion',
        transport: 'http',
        url: 'https://mcp.example.com/notion',
        headerNames: [],
        authKind: 'none',
        status: 'connected',
        toolCount: null,
        toolsJson: null,
        createdAt: 100,
        updatedAt: 100,
      })
      .run();

    const diag = buildCoordinatorDiagnostics(
      { db: s.db, machineHub: s.machineHub, user: s.user },
      s.team.id,
    );
    expect(
      diag.coordinator.offeredTools.some((name) =>
        name.startsWith(connectorToolName('notion', '')),
      ),
    ).toBe(false);
  });

  test('handles omitted threadId selection, null threadId fallback, non-owner thread, side threads, and unknown team/thread 404s', async () => {
    const s = bootServer();
    server = s;

    const noThreadRes = await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics`);
    expect(noThreadRes.status).toBe(200);
    const noThreadBody = (await noThreadRes.json()) as CoordinatorDiagnostics;
    expect(noThreadBody.threadId).toBeNull();
    expect(noThreadBody.coordinator.coreToolsPresent).toBe(true);

    const projectId = 'proj-1';
    s.db.insert(projectTable).values({ id: projectId, name: 'P1', teamId: s.team.id }).run();
    s.db.insert(userTable).values({ id: 'user-other', displayName: 'Guest' }).run();
    const otherChiefId = `chief-user-other-${s.team.id}`;
    insertMainChief(s, {
      chiefId: otherChiefId,
      threadId: 'thread-other-user',
      userId: 'user-other',
      updatedAt: 9_000,
    });
    const ownerChiefId = `chief-${s.user.id}-${s.team.id}`;
    const ownerMainThreadId = insertMainChief(s, {
      chiefId: ownerChiefId,
      threadId: 'thread-owner-main',
      userId: s.user.id,
      updatedAt: 5_000,
    });
    insertMainChief(s, {
      chiefId: ownerChiefId,
      threadId: 'thread-owner-project',
      userId: s.user.id,
      projectId,
      updatedAt: 9_500,
    });
    const digestId = chiefDigestThreadId(ownerChiefId);
    const memoryId = chiefMemoryThreadId(ownerChiefId);
    insertMainChief(s, {
      chiefId: ownerChiefId,
      threadId: digestId,
      userId: s.user.id,
      updatedAt: 9_800,
    });
    insertMainChief(s, {
      chiefId: ownerChiefId,
      threadId: memoryId,
      userId: s.user.id,
      updatedAt: 9_900,
    });

    const defaultRes = await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics`);
    expect(defaultRes.status).toBe(200);
    const defaultBody = (await defaultRes.json()) as CoordinatorDiagnostics;
    expect(defaultBody.threadId).toBe(ownerMainThreadId);

    const nonOwnerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/diagnostics?threadId=thread-other-user`,
    );
    expect(nonOwnerRes.status).toBe(200);
    const nonOwnerBody = (await nonOwnerRes.json()) as CoordinatorDiagnostics;
    expect(nonOwnerBody.threadId).toBe('thread-other-user');

    expect(
      (await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics?threadId=${memoryId}`))
        .status,
    ).toBe(404);
    expect(
      (await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics?threadId=${digestId}`))
        .status,
    ).toBe(404);
    expect(
      (await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics?threadId=missing-thread`))
        .status,
    ).toBe(404);
    expect((await s.app.request('/api/teams/unknown-team/chief/diagnostics')).status).toBe(404);
  });

  test('returns null deploy and empty capabilities when deployRecordPath is absent and machine capabilities are null', async () => {
    const dir = makeTempDir('diag-missing-deploy-');
    const s = bootServer({ deployRecordPath: join(dir, 'missing.json') });
    server = s;
    const machineId = insertMachine(s, { name: 'null-caps' });
    s.db
      .update(machineTable)
      .set({ capabilities: null })
      .where(eq(machineTable.id, machineId))
      .run();

    const res = await s.app.request(`/api/teams/${s.team.id}/chief/diagnostics`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as CoordinatorDiagnostics;
    expect(body.deploy).toBeNull();
    expect(body.serverVersion.commit).toBeNull();
    expect(body.machines[0]?.capabilities).toEqual({ tools: [], mcpServers: [], skills: [] });
  });
});
