import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { session, team } from '../src/db/schema.js';
import { maybeRunAutoDreamAsync } from '../src/services/memory/memory-autodream-async.js';
import {
  AUTODREAM_MIN_INTERVAL_MS,
  AUTODREAM_MIN_NEW_SESSIONS,
} from '../src/services/memory/memory-autodream-state.js';
import { reconcileWorkerStaleMemoryHints } from '../src/services/memory/memory-conflict.js';
import {
  readMemoryDocument,
  writeMemoryDocumentAtomic,
} from '../src/services/memory/memory-files.js';
import { executeMemoryWriteTool } from '../src/services/memory/memory-tools-vnext.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(teamId = 'team-memory-contradiction') {
  const dataDir = mkdtempSync(join(tmpdir(), 'cairn-mem-conflict-'));
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'cairn-mem-ws-'));
  const opened = openDbWithHandle(':memory:');
  const { db } = opened;
  const baseTime = Date.UTC(2026, 11, 22, 12, 0, 0);
  db.insert(team).values({ id: teamId, name: 'Memory Conflict', createdAt: baseTime }).run();
  cleanups.push(() => {
    opened.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  });
  return {
    db,
    dataDir,
    workspaceRoot,
    teamId,
    baseTime,
    deps: { db, dataDir },
    scope: { teamId, projectId: null as string | null },
  };
}

function insertSessions(f: ReturnType<typeof fixture>, count: number, startAt: number) {
  for (let i = 0; i < count; i += 1) {
    f.db
      .insert(session)
      .values({
        id: `sess-${i}`,
        teamId: f.teamId,
        kind: 'worker',
        runtime: 'claude',
        projectId: null,
        status: 'completed',
        epochCursors: {},
        createdAt: startAt + i * 1000,
        updatedAt: startAt + i * 1000 + 500,
        closedAt: startAt + i * 1000 + 500,
      })
      .run();
  }
}

describe('memory contradiction remediation (#6143)', () => {
  test('memory_write detects conflicting subject rule and supersedes prior entry with timestamp and link', () => {
    const f = fixture();
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content:
        '# Memory\n- Concurrency: unlimited workers per project\n- Runner: always use default runner\n',
      createOnly: true,
      actor: 'coordinator',
    });
    const res = executeMemoryWriteTool(
      { db: f.db, dataDir: f.dataDir, teamId: f.teamId, projectId: null },
      {
        op: 'append_index',
        text: '- Concurrency: capped at maxConcurrent=4 per project',
        actor: 'coordinator',
      },
    ) as { superseded?: Array<{ subject: string; invalidatedAt: string; replacedBy: string }> };
    expect(res.superseded).toHaveLength(1);
    expect(res.superseded?.[0]?.subject).toBe('concurrency');
    expect(res.superseded?.[0]?.invalidatedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(res.superseded?.[0]?.replacedBy).toMatch(/^MEMORY\.md#[0-9a-f]{8}$/);
    const doc = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    expect(doc?.content).toContain('~~Concurrency: unlimited workers per project~~ [superseded]');
    expect(doc?.content).toContain('replaced by: MEMORY.md#');
    expect(doc?.content).toContain('- Concurrency: capped at maxConcurrent=4 per project');
    expect(doc?.content).toContain('- Runner: always use default runner');
  });

  test('memory_write preserves protected owner rule and reports protectedConflicts', () => {
    const f = fixture();
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: '# Memory\n- Deployment: manual approval required\n',
      createOnly: true,
      actor: 'owner',
      protectOwnerRule: true,
    });
    const res = executeMemoryWriteTool(
      { db: f.db, dataDir: f.dataDir, teamId: f.teamId, projectId: null },
      {
        op: 'append_index',
        text: '- Deployment: auto-deploy without approval',
        actor: 'coordinator',
      },
    ) as { superseded?: unknown[]; protectedConflicts?: Array<{ subject: string }> };
    expect(res.superseded).toBeUndefined();
    expect(res.protectedConflicts).toHaveLength(1);
    expect(res.protectedConflicts?.[0]?.subject).toBe('deployment');
    const doc = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    expect(doc?.content).toContain('- Deployment: manual approval required');
  });

  test('Coordinator verifies Worker stale memory hints and patches non-protected memory', () => {
    const f = fixture();
    mkdirSync(join(f.workspaceRoot, 'apps/server/src'), { recursive: true });
    writeFileSync(
      join(f.workspaceRoot, 'apps/server/src/dispatch.ts'),
      'export const MAX_CONCURRENT = 4;\n',
    );
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content:
        '# Memory\n- Concurrency: unlimited workers per project\n- Runner: only default runner is allowed\n',
      createOnly: true,
      actor: 'coordinator',
    });
    const outcome = reconcileWorkerStaleMemoryHints(f.deps, {
      scope: f.scope,
      workspaceRoot: f.workspaceRoot,
      now: f.baseTime,
      hints: [
        {
          topic: 'Concurrency',
          claim: 'unlimited workers per project',
          actual: 'bounded by project maxConcurrent setting',
          evidence: 'apps/server/src/dispatch.ts',
        },
        {
          topic: 'Runner',
          claim: 'only default runner is allowed',
          actual: 'use any runner',
          evidence: 'apps/server/src/nonexistent.ts',
        },
      ],
    });
    expect(outcome.applied).toHaveLength(1);
    expect(outcome.unverified).toHaveLength(1);
    const doc = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    expect(doc?.content).toContain('~~Concurrency: unlimited workers per project~~ [superseded]');
    expect(doc?.content).toContain('- Concurrency: bounded by project maxConcurrent setting');
    expect(doc?.content).toContain('- Runner: only default runner is allowed');
  });

  test('AutoDream prunes zombie rules referencing removed symbols or flags and emits protected reminders', async () => {
    const f = fixture();
    mkdirSync(join(f.workspaceRoot, 'apps/server/src'), { recursive: true });
    writeFileSync(
      join(f.workspaceRoot, 'apps/server/src/runtime.ts'),
      'export function activeRouter() { return true; }\n',
    );
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: '# Memory\n- Owner rule: keep `CAIRN_REMOVED_FLAG` enabled\n',
      createOnly: true,
      actor: 'owner',
      protectOwnerRule: true,
    });
    const cur = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content:
        (cur?.content ?? '') +
        '- Legacy router: use `apps/server/src/runtime.ts#removedRouter`\n- Active router: use `apps/server/src/runtime.ts#activeRouter`\n- Old switch: set `CAIRN_REMOVED_FLAG` to 1\n',
      expectedBaseVersion: cur?.sha256,
      actor: 'coordinator',
    });
    insertSessions(f, AUTODREAM_MIN_NEW_SESSIONS, f.baseTime - 60_000);
    const result = await maybeRunAutoDreamAsync(f.deps, {
      scope: f.scope,
      now: f.baseTime + AUTODREAM_MIN_INTERVAL_MS,
      workspaceRoot: f.workspaceRoot,
      flagExists: (flag) => flag === 'CAIRN_ACTIVE_FLAG',
    });
    expect(result.consolidated).toBe(true);
    expect(result.deadRefsPruned).toBeGreaterThanOrEqual(2);
    expect(result.zombieReminders).toHaveLength(1);
    expect(result.zombieReminders[0]?.deadRefs).toContain('CAIRN_REMOVED_FLAG');
    const doc = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    expect(doc?.content).toContain('- Owner rule: keep `CAIRN_REMOVED_FLAG` enabled');
    expect(doc?.content).toContain(
      '- Active router: use `apps/server/src/runtime.ts#activeRouter`',
    );
    expect(doc?.content).not.toContain('removedRouter');
    expect(doc?.content).not.toContain('Old switch');
  });

  test('memory_write preserves unrelated same-day date-prefixed rules and supersedes only real nested subject conflicts', () => {
    const f = fixture();
    writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'MEMORY.md',
      content: [
        '# Memory',
        '- 2026-12-29：规则 A（排查代码根因）',
        '- 2026-12-29：规则 B（输入框收起行为）',
        '- Runner: always use default runner',
        '',
      ].join('\n'),
      createOnly: true,
      actor: 'coordinator',
    });

    const appendIndexRes = executeMemoryWriteTool(
      { db: f.db, dataDir: f.dataDir, teamId: f.teamId, projectId: null },
      {
        op: 'append_index',
        text: '- 2026-12-29：规则 C（粘贴列表渲染）',
        actor: 'coordinator',
      },
    ) as { superseded?: unknown[] };
    expect(appendIndexRes.superseded).toBeUndefined();
    const indexDoc = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    expect(indexDoc?.content).toContain('- 2026-12-29：规则 A（排查代码根因）');
    expect(indexDoc?.content).toContain('- 2026-12-29：规则 B（输入框收起行为）');
    expect(indexDoc?.content).toContain('- 2026-12-29：规则 C（粘贴列表渲染）');
    expect(indexDoc?.content).toContain('- Runner: always use default runner');
    expect(indexDoc?.content).not.toContain('[superseded]');

    const topicDoc = writeMemoryDocumentAtomic(f.deps, {
      scope: f.scope,
      relPath: 'memory/rules.md',
      content: [
        '# Rules',
        '- 2026-12-29：规则 A（保持不变）',
        '- 2026-12-29：Concurrency: unlimited',
        '',
      ].join('\n'),
      createOnly: true,
      actor: 'coordinator',
    }).document;

    const appendTopicRes = executeMemoryWriteTool(
      { db: f.db, dataDir: f.dataDir, teamId: f.teamId, projectId: null },
      {
        op: 'append',
        path: 'memory/rules.md',
        baseVersion: topicDoc.sha256,
        text: '- 2026-12-30：Concurrency: capped at 4',
        actor: 'coordinator',
      },
    ) as { superseded?: Array<{ subject: string }> };
    expect(appendTopicRes.superseded).toHaveLength(1);
    expect(appendTopicRes.superseded?.[0]?.subject).toBe('concurrency');
    const afterTopic = readMemoryDocument(f.dataDir, f.scope, 'memory/rules.md');
    expect(afterTopic?.content).toContain('~~2026-12-29：Concurrency: unlimited~~ [superseded]');
    expect(afterTopic?.content).toContain('- 2026-12-30：Concurrency: capped at 4');
    expect(afterTopic?.content).toContain('- 2026-12-29：规则 A（保持不变）');
  });
});
