import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type Db, openMemoryDb } from '../src/db/client.js';
import { chief, chiefThread, machine, project } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import {
  COORDINATOR_WORKSPACE_ARCHIVED_GRACE_MS,
  COORDINATOR_WORKSPACE_FILE_TTL_MS,
  COORDINATOR_WORKSPACE_FOLDER_OFFLINE,
  COORDINATOR_WORKSPACE_LOCKED_TURN,
  COORDINATOR_WORKSPACE_NO_COMPUTER,
  chiefTurnLocked,
  coordinatorWorkspaceOffered,
  coordinatorWorkspaceRoot,
  coordinatorWorkspaceTarget,
  ensureCoordinatorWorkspace,
  sweepCoordinatorWorkspaces,
} from '../src/services/coordinator/coordinator-workspace.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedThread(db: Db, threadId: string, archivedAt: number | null = null) {
  const { user, team } = seed(db);
  const now = Date.now();
  const chiefRow = db.select().from(chief).limit(1).get();
  const chiefId = chiefRow?.id ?? 'chief-seed-1';
  if (!chiefRow) {
    db.insert(chief)
      .values({ id: chiefId, userId: user.id, teamId: team.id, createdAt: now })
      .run();
  }
  db.insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: user.id,
      teamId: team.id,
      projectId: null,
      title: 'Coordinator',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: now,
      createdAt: now,
      updatedAt: now,
      archivedAt,
    })
    .run();
}

describe('coordinator workspace isolation & 3-layer GC', () => {
  test('creates per-thread 0700 empty scratch directory and rejects traversal ids', () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-ws-'));
    tempDirs.push(root);

    const dirA = ensureCoordinatorWorkspace(root, 'chief-thread-a');
    const dirAAgain = ensureCoordinatorWorkspace(root, 'chief-thread-a');
    const dirB = ensureCoordinatorWorkspace(root, 'chief-thread-b');
    expect(dirAAgain).toBe(dirA);
    expect(dirA).not.toBe(dirB);
    expect(existsSync(dirA)).toBe(true);
    expect(existsSync(join(dirA, '.git'))).toBe(false);
    expect(statSync(dirA).mode & 0o777).toBe(0o700);

    expect(() => ensureCoordinatorWorkspace(root, '../evil')).toThrow(/unsafe coordinator thread/);
    expect(() => ensureCoordinatorWorkspace(root, 'a/b')).toThrow(/unsafe coordinator thread/);
  });

  test('deletes expired TTL files and evicts oldest files above maxBytesPerWorkspace while keeping fresh files', () => {
    const db = openMemoryDb();
    const root = mkdtempSync(join(tmpdir(), 'cairn-ws-ttl-'));
    tempDirs.push(root);
    seedThread(db, 'chief-live');
    const ws = ensureCoordinatorWorkspace(root, 'chief-live');

    const now = 1_800_000_000_000;
    const expiredPath = join(ws, 'old.txt');
    const midPath = join(ws, 'mid.txt');
    const freshPath = join(ws, 'fresh.txt');
    writeFileSync(expiredPath, 'a'.repeat(50));
    writeFileSync(midPath, 'b'.repeat(60));
    writeFileSync(freshPath, 'c'.repeat(60));

    const expiredDate = new Date(now - COORDINATOR_WORKSPACE_FILE_TTL_MS - 5_000);
    const midDate = new Date(now - 60_000);
    const freshDate = new Date(now - 1_000);
    utimesSync(expiredPath, expiredDate, expiredDate);
    utimesSync(midPath, midDate, midDate);
    utimesSync(freshPath, freshDate, freshDate);

    const nested = join(ws, 'nested');
    mkdirSync(nested);
    const nestedExpired = join(nested, 'stale.txt');
    writeFileSync(nestedExpired, 'z'.repeat(10));
    utimesSync(nestedExpired, expiredDate, expiredDate);

    const outerEmpty = join(ws, 'outer-empty');
    const innerEmpty = join(outerEmpty, 'inner-empty');
    mkdirSync(innerEmpty, { recursive: true });
    const deepExpired = join(innerEmpty, 'deep-stale.txt');
    writeFileSync(deepExpired, 'q'.repeat(5));
    utimesSync(deepExpired, expiredDate, expiredDate);

    const keepParent = join(ws, 'keep-parent');
    const keepChild = join(keepParent, 'keep-child');
    mkdirSync(keepChild, { recursive: true });
    const keepLive = join(keepChild, 'live.txt');
    writeFileSync(keepLive, 'k'.repeat(5));
    utimesSync(keepLive, freshDate, freshDate);

    const infoSpy = vi.fn();
    const res = sweepCoordinatorWorkspaces(
      { db, streamsDir: root, logger: { info: infoSpy } },
      { now, maxBytesPerWorkspace: 65 },
    );

    expect(res.removedWorkspaces).toBe(0);
    expect(res.removedFiles).toBe(4);
    expect(existsSync(expiredPath)).toBe(false);
    expect(existsSync(nested)).toBe(false);
    expect(existsSync(outerEmpty)).toBe(false);
    expect(existsSync(keepLive)).toBe(true);
    expect(existsSync(midPath)).toBe(false);
    expect(existsSync(freshPath)).toBe(true);
    expect(infoSpy).toHaveBeenCalledTimes(1);
  });

  test('logs warnings on unreadable workspace root, skips ENOENT, preserves unreadable subdirs, and logs empty workspace removal', () => {
    const db = openMemoryDb();
    const missingRoot = join(tmpdir(), `cairn-ws-missing-${Date.now()}-${Math.random()}`);
    const warnMissing = vi.fn();
    expect(
      sweepCoordinatorWorkspaces({
        db,
        streamsDir: missingRoot,
        logger: { warn: warnMissing },
      }),
    ).toEqual({ removedWorkspaces: 0, removedFiles: 0, reclaimedBytes: 0 });
    expect(warnMissing).not.toHaveBeenCalled();

    const fileRootParent = mkdtempSync(join(tmpdir(), 'cairn-ws-notdir-'));
    tempDirs.push(fileRootParent);
    writeFileSync(coordinatorWorkspaceRoot(fileRootParent), 'not-a-dir');
    const warnNotDir = vi.fn();
    expect(
      sweepCoordinatorWorkspaces({
        db,
        streamsDir: fileRootParent,
        logger: { warn: warnNotDir },
      }),
    ).toEqual({ removedWorkspaces: 0, removedFiles: 0, reclaimedBytes: 0 });
    expect(warnNotDir).toHaveBeenCalledTimes(1);

    const root = mkdtempSync(join(tmpdir(), 'cairn-ws-perm-'));
    tempDirs.push(root);
    seedThread(db, 'chief-perm');
    const ws = ensureCoordinatorWorkspace(root, 'chief-perm');
    const guardParent = join(ws, 'guard-parent');
    const unreadable = join(guardParent, 'unreadable');
    mkdirSync(unreadable, { recursive: true });
    const emptyOrphan = ensureCoordinatorWorkspace(root, 'chief-empty-orphan');

    chmodSync(unreadable, 0o000);
    const infoSpy = vi.fn();
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      const res = sweepCoordinatorWorkspaces({
        db,
        streamsDir: root,
        logger: { info: infoSpy },
      });
      expect(res.removedWorkspaces).toBe(1);
      expect(res.removedFiles).toBe(0);
      expect(existsSync(emptyOrphan)).toBe(false);
      expect(existsSync(unreadable)).toBe(true);
      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalledTimes(2);
    } finally {
      debugSpy.mockRestore();
      chmodSync(unreadable, 0o700);
    }
  });

  test('chiefTurnLocked, coordinatorWorkspaceOffered, and coordinatorWorkspaceTarget enforce routing, fallback, and lock rules', () => {
    const db = openMemoryDb();
    const { user, team } = seed(db);
    const now = Date.now();
    db.insert(chief)
      .values({ id: 'chief-r1', userId: user.id, teamId: team.id, createdAt: now })
      .run();
    db.insert(chiefThread)
      .values({
        id: 'thread-r1',
        chiefId: 'chief-r1',
        userId: user.id,
        teamId: team.id,
        projectId: null,
        title: 'Coordinator',
        sessionId: 'sess-r1',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const makeStep = (overrides: {
      prompt?: string | null;
      scopeProjectId?: string | null;
      targetMachineId?: string | null;
    }) => ({
      id: 'step-1',
      buildId: 'conv-1',
      prompt: overrides.prompt ?? 'hello',
      scopeProjectId: overrides.scopeProjectId ?? null,
      targetMachineId: overrides.targetMachineId ?? null,
    });

    expect(chiefTurnLocked(makeStep({ prompt: 'plain prompt' }))).toBe(false);
    expect(chiefTurnLocked(makeStep({ prompt: '[wake:mail] provenance=mail:m1\nhi' }))).toBe(true);
    expect(chiefTurnLocked(makeStep({ prompt: '[wake:edit] provenance=memory-edit:e1\nhi' }))).toBe(
      true,
    );
    expect(
      chiefTurnLocked(makeStep({ prompt: '[wake:bg] provenance=background-summary:s1\nhi' })),
    ).toBe(true);

    expect(coordinatorWorkspaceOffered(db, 'missing-thread')).toBe(false);
    expect(coordinatorWorkspaceOffered(db, 'thread-r1')).toBe(false);

    db.insert(machine)
      .values([
        {
          id: 'm-retired',
          teamId: team.id,
          name: 'retired',
          kind: 'local',
          tokenHash: 'h-ret',
          lastSeenAt: now,
          retiredAt: now,
          capabilities: { mcpServers: [], skills: [], coordinatorWorkspace: true },
        },
        {
          id: 'm-no-ws',
          teamId: team.id,
          name: 'no-ws',
          kind: 'local',
          tokenHash: 'h-nows',
          lastSeenAt: now,
          retiredAt: null,
          capabilities: { mcpServers: [], skills: [] },
        },
      ])
      .run();
    expect(coordinatorWorkspaceOffered(db, 'thread-r1')).toBe(false);

    db.insert(machine)
      .values([
        {
          id: 'm-pref',
          teamId: team.id,
          name: 'pref',
          kind: 'local',
          tokenHash: 'h-pref',
          lastSeenAt: now,
          retiredAt: null,
          capabilities: { mcpServers: [], skills: [], coordinatorWorkspace: true },
        },
        {
          id: 'm-fb',
          teamId: team.id,
          name: 'fb',
          kind: 'local',
          tokenHash: 'h-fb',
          lastSeenAt: now,
          retiredAt: null,
          capabilities: { mcpServers: [], skills: [], coordinatorWorkspace: true },
        },
      ])
      .run();
    expect(coordinatorWorkspaceOffered(db, 'thread-r1')).toBe(true);

    db.insert(project)
      .values([
        {
          id: 'proj-gh-branch',
          teamId: team.id,
          name: 'GH With Branch',
          repoKind: 'github',
          githubRepo: 'acme/app',
          baseBranch: 'main',
        },
        {
          id: 'proj-gh-nobranch',
          teamId: team.id,
          name: 'GH No Branch',
          repoKind: 'github',
          githubRepo: 'acme/plain',
          baseBranch: null,
        },
        {
          id: 'proj-hosted',
          teamId: team.id,
          name: 'Hosted',
          repoKind: 'hosted',
          repoName: 'hosted-repo',
        },
        {
          id: 'proj-local',
          teamId: team.id,
          name: 'Local',
          repoKind: 'local',
          localPath: '/tmp/local-repo',
        },
      ])
      .run();

    const connected = new Set<string>(['m-pref', 'm-fb']);
    const deps = {
      db,
      machineHub: {
        isConnected: (id: string) => connected.has(id),
      } as never,
    };

    expect(
      coordinatorWorkspaceTarget(
        deps,
        makeStep({ prompt: '[wake:mail] provenance=mail:m1\nhi' }),
        team.id,
      ),
    ).toEqual({ kind: 'refused', text: COORDINATOR_WORKSPACE_LOCKED_TURN });

    const directNoProj = coordinatorWorkspaceTarget(
      deps,
      makeStep({ targetMachineId: 'm-pref' }),
      team.id,
    );
    expect(directNoProj).toEqual({
      kind: 'ready',
      machineId: 'm-pref',
      workspace: { conversationId: 'conv-1' },
    });
    expect('fallbackFromMachineId' in directNoProj).toBe(false);

    const withBranch = coordinatorWorkspaceTarget(
      deps,
      makeStep({ scopeProjectId: 'proj-gh-branch', targetMachineId: 'm-pref' }),
      team.id,
    );
    expect(withBranch).toEqual({
      kind: 'ready',
      machineId: 'm-pref',
      workspace: {
        conversationId: 'conv-1',
        project: {
          id: 'proj-gh-branch',
          repo: {
            kind: 'github',
            cloneUrl: 'https://github.com/acme/app.git',
            baseBranch: 'main',
          },
        },
      },
    });

    const withoutBranch = coordinatorWorkspaceTarget(
      deps,
      makeStep({ scopeProjectId: 'proj-gh-nobranch', targetMachineId: 'm-pref' }),
      team.id,
    );
    expect(withoutBranch).toEqual({
      kind: 'ready',
      machineId: 'm-pref',
      workspace: {
        conversationId: 'conv-1',
        project: {
          id: 'proj-gh-nobranch',
          repo: {
            kind: 'github',
            cloneUrl: 'https://github.com/acme/plain.git',
          },
        },
      },
    });
    if (withoutBranch.kind === 'ready' && withoutBranch.workspace.project?.repo) {
      expect('baseBranch' in withoutBranch.workspace.project.repo).toBe(false);
    }

    const hosted = coordinatorWorkspaceTarget(
      deps,
      makeStep({ scopeProjectId: 'proj-hosted', targetMachineId: 'm-pref' }),
      team.id,
    );
    expect(hosted).toEqual({
      kind: 'ready',
      machineId: 'm-pref',
      workspace: {
        conversationId: 'conv-1',
        project: {
          id: 'proj-hosted',
          repo: null,
        },
      },
    });

    connected.delete('m-pref');
    const fallback = coordinatorWorkspaceTarget(
      deps,
      makeStep({ scopeProjectId: 'proj-gh-branch', targetMachineId: 'm-pref' }),
      team.id,
    );
    expect(fallback).toEqual({
      kind: 'ready',
      machineId: 'm-fb',
      fallbackFromMachineId: 'm-pref',
      workspace: {
        conversationId: 'conv-1',
        project: {
          id: 'proj-gh-branch',
          repo: {
            kind: 'github',
            cloneUrl: 'https://github.com/acme/app.git',
            baseBranch: 'main',
          },
        },
      },
    });

    expect(
      coordinatorWorkspaceTarget(
        deps,
        makeStep({ scopeProjectId: 'proj-local', targetMachineId: 'm-pref' }),
        team.id,
      ),
    ).toEqual({ kind: 'refused', text: COORDINATOR_WORKSPACE_FOLDER_OFFLINE });

    connected.clear();
    expect(
      coordinatorWorkspaceTarget(
        deps,
        makeStep({ scopeProjectId: 'proj-gh-branch', targetMachineId: 'm-pref' }),
        team.id,
      ),
    ).toEqual({ kind: 'refused', text: COORDINATOR_WORKSPACE_NO_COMPUTER });
  });

  test('skips active-turn threads, removes deleted/archived workspaces past grace window', () => {
    const db = openMemoryDb();
    const root = mkdtempSync(join(tmpdir(), 'cairn-ws-gc-'));
    tempDirs.push(root);
    const now = 1_800_000_000_000;

    seedThread(db, 'chief-archived-old', now - COORDINATOR_WORKSPACE_ARCHIVED_GRACE_MS - 1_000);
    seedThread(db, 'chief-archived-recent', now - 10_000);

    const wsMissing = ensureCoordinatorWorkspace(root, 'chief-deleted');
    const wsArchOld = ensureCoordinatorWorkspace(root, 'chief-archived-old');
    const wsArchRecent = ensureCoordinatorWorkspace(root, 'chief-archived-recent');

    writeFileSync(join(wsMissing, 'x.txt'), '123');
    writeFileSync(join(wsArchOld, 'y.txt'), '4567');
    writeFileSync(join(wsArchRecent, 'z.txt'), '89');

    // Active-turn guard protects even a missing/archived workspace while turn is running.
    const res1 = sweepCoordinatorWorkspaces(
      {
        db,
        streamsDir: root,
        isActiveThread: (id) => id === 'chief-deleted',
      },
      { now },
    );
    expect(res1.removedWorkspaces).toBe(1);
    expect(existsSync(wsMissing)).toBe(true);
    expect(existsSync(wsArchOld)).toBe(false);
    expect(existsSync(wsArchRecent)).toBe(true);

    // Once turn is inactive, deleted thread workspace is cleaned up.
    const res2 = sweepCoordinatorWorkspaces({ db, streamsDir: root }, { now });
    expect(res2.removedWorkspaces).toBe(1);
    expect(existsSync(wsMissing)).toBe(false);
  });
});
