import { describe, expect, it } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import {
  listActiveWorkerScopeLeases,
  releaseWorkerScopeLease,
} from '../src/services/oar/worker-scope-leases.js';
import {
  formatTouchedFileOverlapAlert,
  processWorkerStreamTouchedFiles,
} from '../src/services/oar/worker-scope-stream.js';

describe('worker-scope-stream', () => {
  it('records normalized relative paths from mutation tool calls and ignores read-only tools', () => {
    const db = openMemoryDb();
    expect(
      processWorkerStreamTouchedFiles({
        db,
        teamId: 'team-1',
        repo: 'proj-cairn',
        sessionId: 'sess-read',
        workspaceRoot: '/repo/worktree',
        records: [
          {
            kind: 'tool_use',
            payload: {
              name: 'Read',
              input: { file_path: '/repo/worktree/apps/server/src/routes/foo.ts' },
            },
          },
        ],
      }),
    ).toEqual([]);
    expect(listActiveWorkerScopeLeases(db, 'team-1')).toEqual([]);

    processWorkerStreamTouchedFiles({
      db,
      teamId: 'team-1',
      repo: 'proj-cairn',
      sessionId: 'sess-edit',
      workspaceRoot: '/repo/worktree',
      records: [
        {
          kind: 'tool_use',
          payload: {
            name: 'Edit',
            input: { file_path: '/repo/worktree/apps/server/src/routes/foo.ts' },
          },
        },
        {
          kind: 'tool_call',
          payload: {
            toolCall: {
              toolName: 'files_patch',
              arguments: {
                files: [{ path: './apps/daemon/src/a.ts' }, { path: 'apps/daemon/src/b.ts' }],
              },
            },
          },
        },
        {
          kind: 'lifecycle',
          payload: {
            event: 'files_changed',
            touchedFiles: ['packages/shared/src/a.ts'],
          },
        },
      ],
      now: 1000,
    });
    const leases = listActiveWorkerScopeLeases(db, 'team-1');
    expect(leases).toHaveLength(1);
    expect(leases[0]?.touchedFiles).toEqual([
      'apps/server/src/routes/foo.ts',
      'apps/daemon/src/a.ts',
      'apps/daemon/src/b.ts',
      'packages/shared/src/a.ts',
    ]);
    releaseWorkerScopeLease(db, 'sess-edit');
  });

  it('auto-registers repo scope leases on stream edits and emits deduplicated overlap alerts', () => {
    const db = openMemoryDb();
    const firstAlerts = processWorkerStreamTouchedFiles({
      db,
      teamId: 'team-1',
      repo: 'proj-cairn',
      sessionId: 'sess-w1',
      workspaceRoot: '/tmp/wt-1',
      records: [
        {
          kind: 'tool_use',
          payload: {
            name: 'Write',
            input: { file_path: '/tmp/wt-1/apps/server/src/index.ts' },
          },
        },
      ],
      now: 1000,
    });
    expect(firstAlerts).toEqual([]);

    const overlapAlerts = processWorkerStreamTouchedFiles({
      db,
      teamId: 'team-1',
      repo: 'proj-cairn',
      sessionId: 'sess-w2',
      workspaceRoot: '/tmp/wt-2',
      records: [
        {
          kind: 'tool_use',
          payload: {
            name: 'Edit',
            input: { file_path: '/tmp/wt-2/apps/server/src/index.ts' },
          },
        },
      ],
      now: 2000,
    });
    expect(overlapAlerts).toHaveLength(1);
    expect(overlapAlerts[0]).toEqual({
      repo: 'proj-cairn',
      sessionId: 'sess-w2',
      otherSessionId: 'sess-w1',
      overlappingFiles: ['apps/server/src/index.ts'],
      detectedAt: 2000,
    });
    const formatted = formatTouchedFileOverlapAlert(overlapAlerts[0]!);
    expect(formatted).toContain('apps/server/src/index.ts');
    expect(formatted).toContain('sess-w2');
    expect(formatted).toContain('sess-w1');

    const deduped = processWorkerStreamTouchedFiles({
      db,
      teamId: 'team-1',
      repo: 'proj-cairn',
      sessionId: 'sess-w2',
      workspaceRoot: '/tmp/wt-2',
      records: [
        {
          kind: 'tool_use',
          payload: {
            name: 'Edit',
            input: { file_path: '/tmp/wt-2/apps/server/src/index.ts' },
          },
        },
      ],
      now: 3000,
    });
    expect(deduped).toEqual([]);

    releaseWorkerScopeLease(db, 'sess-w1');
    releaseWorkerScopeLease(db, 'sess-w2');
  });
});
