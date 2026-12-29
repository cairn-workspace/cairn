import { describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import {
  acquireWorkerScopeLease,
  findWorkerScopeCollision,
  listActiveWorkerScopeLeases,
  normalizeScopePath,
  releaseWorkerScopeLease,
  reportWorkerTouchedFiles,
  scopesOverlap,
} from '../src/services/oar/worker-scope-leases.js';

describe('worker scope leases and touched-file overlap detection (#7064)', () => {
  test('normalizes relative scope paths and distinguishes overlapping prefixes from siblings', () => {
    expect(normalizeScopePath('./apps/server/src/services/**')).toBe('apps/server/src/services');
    expect(normalizeScopePath('apps\\server\\src\\index.ts')).toBe('apps/server/src/index.ts');
    expect(scopesOverlap('apps/server/src', 'apps/server/src/services/oar.ts')).toBe(true);
    expect(scopesOverlap('apps/server/src/services/oar.ts', 'apps/server/src/**')).toBe(true);
    expect(scopesOverlap('apps/server', 'apps/server-extra/index.ts')).toBe(false);
    expect(scopesOverlap('apps/server/a.ts', 'apps/daemon/a.ts')).toBe(false);
  });

  test('serializes duplicate repo + issueId dispatch and unblocks on release', () => {
    const db = openMemoryDb();
    const first = acquireWorkerScopeLease(db, {
      sessionId: 'sess-1',
      teamId: 'team-1',
      repo: 'cairn-workspace/cairn',
      issueId: '7064',
      plannedScopes: ['apps/server/src/services/oar/worker-scope-leases.ts'],
      now: 1000,
    });
    expect(first.acquired).toBe(true);

    const duplicate = acquireWorkerScopeLease(db, {
      sessionId: 'sess-2',
      teamId: 'team-1',
      repo: 'cairn-workspace/cairn',
      issueId: '7064',
      plannedScopes: ['apps/daemon/src/index.ts'],
      now: 2000,
    });
    expect(duplicate).toEqual({
      acquired: false,
      conflict: {
        kind: 'issue',
        blockerSessionId: 'sess-1',
        repo: 'cairn-workspace/cairn',
        issueId: '7064',
      },
    });
    expect(listActiveWorkerScopeLeases(db, 'team-1')).toHaveLength(1);

    const released = releaseWorkerScopeLease(db, 'sess-1');
    expect(released.released).toBe(true);
    expect(released.unblockedSessionIds).toEqual(['sess-2']);

    const retry = acquireWorkerScopeLease(db, {
      sessionId: 'sess-2',
      teamId: 'team-1',
      repo: 'cairn-workspace/cairn',
      issueId: '7064',
      plannedScopes: ['apps/daemon/src/index.ts'],
      now: 3000,
    });
    expect(retry.acquired).toBe(true);
  });

  test('serializes overlapping planned scopes while allowing non-overlapping tasks concurrently', () => {
    const db = openMemoryDb();
    expect(
      acquireWorkerScopeLease(db, {
        sessionId: 'sess-a',
        teamId: 'team-1',
        repo: 'cairn-workspace/cairn',
        issueId: '7001',
        plannedScopes: ['apps/server/src/services/oar/**'],
        now: 1000,
      }).acquired,
    ).toBe(true);

    const parallel = acquireWorkerScopeLease(db, {
      sessionId: 'sess-b',
      teamId: 'team-1',
      repo: 'cairn-workspace/cairn',
      issueId: '7002',
      plannedScopes: ['apps/daemon/src/runtime/**'],
      now: 1500,
    });
    expect(parallel.acquired).toBe(true);

    const colliding = acquireWorkerScopeLease(db, {
      sessionId: 'sess-c',
      teamId: 'team-1',
      repo: 'cairn-workspace/cairn',
      issueId: '7003',
      plannedScopes: ['apps/server/src/services/oar/worker-dispatch-core.ts'],
      now: 2000,
    });
    expect(colliding).toEqual({
      acquired: false,
      conflict: {
        kind: 'scope',
        blockerSessionId: 'sess-a',
        repo: 'cairn-workspace/cairn',
        overlappingScopes: ['apps/server/src/services/oar/worker-dispatch-core.ts'],
      },
    });

    const otherRepo = acquireWorkerScopeLease(db, {
      sessionId: 'sess-d',
      teamId: 'team-1',
      repo: 'cairn-workspace/other-repo',
      issueId: '7001',
      plannedScopes: ['apps/server/src/services/oar/**'],
      now: 2500,
    });
    expect(otherRepo.acquired).toBe(true);
    expect(listActiveWorkerScopeLeases(db, 'team-1')).toHaveLength(3);
  });

  test('detects live touched-file overlap between concurrent workers and deduplicates repeat alerts', () => {
    const db = openMemoryDb();
    acquireWorkerScopeLease(db, {
      sessionId: 'sess-1',
      teamId: 'team-1',
      repo: 'cairn-workspace/cairn',
      issueId: '7010',
      plannedScopes: ['apps/server/src/services/oar'],
      now: 1000,
    });
    acquireWorkerScopeLease(db, {
      sessionId: 'sess-2',
      teamId: 'team-1',
      repo: 'cairn-workspace/cairn',
      issueId: '7011',
      plannedScopes: ['apps/server/src/services/tasks'],
      now: 1100,
    });

    const firstAlerts = reportWorkerTouchedFiles(db, {
      sessionId: 'sess-1',
      files: ['./packages/shared/src/types.ts'],
      now: 2000,
    });
    expect(firstAlerts).toEqual([]);

    const overlapAlerts = reportWorkerTouchedFiles(db, {
      sessionId: 'sess-2',
      files: ['packages/shared/src/types.ts', 'apps/server/src/services/tasks/todos.ts'],
      now: 2500,
    });
    expect(overlapAlerts).toEqual([
      {
        repo: 'cairn-workspace/cairn',
        sessionId: 'sess-2',
        otherSessionId: 'sess-1',
        overlappingFiles: ['packages/shared/src/types.ts'],
        detectedAt: 2500,
      },
    ]);

    const repeatAlerts = reportWorkerTouchedFiles(db, {
      sessionId: 'sess-2',
      files: ['packages/shared/src/types.ts'],
      now: 3000,
    });
    expect(repeatAlerts).toEqual([]);

    const futureCollision = findWorkerScopeCollision(db, 'team-1', {
      sessionId: 'sess-3',
      repo: 'cairn-workspace/cairn',
      plannedScopes: ['packages/shared/src/types.ts'],
    });
    expect(futureCollision).toEqual({
      kind: 'scope',
      blockerSessionId: 'sess-1',
      repo: 'cairn-workspace/cairn',
      overlappingScopes: ['packages/shared/src/types.ts'],
    });
  });
});
