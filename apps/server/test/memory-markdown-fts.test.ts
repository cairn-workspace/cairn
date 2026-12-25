import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { HttpError } from '../src/lib/errors.js';
import { boundMemoryPrompt } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import {
  appendMemoryJournal,
  MEMORY_REMOVED_FILE,
  memoryScopeRoot,
  readMemoryDocument,
  writeMemoryDocumentAtomic,
} from '../src/services/memory/memory-files.js';
import {
  memoryFtsMatchQuery,
  rebuildMemoryIndex,
  reconcileMemoryFts,
  searchMemoryFts,
} from '../src/services/memory/memory-index.js';
import {
  executeMemorySearchTool,
  executeMemoryWriteTool,
} from '../src/services/memory/memory-tools-vnext.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(teamId = 'team-memory-fts') {
  const dataDir = mkdtempSync(join(tmpdir(), 'cairn-memory-fts-'));
  const db = openMemoryDb();
  cleanups.push(() => {
    (db as unknown as { $client: { close(): void } }).$client.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    db,
    dataDir,
    deps: { db, dataDir },
    scope: { teamId, projectId: null },
    tools: { db, dataDir, teamId, projectId: null },
  };
}

function write(
  fixtureValue: ReturnType<typeof fixture>,
  relPath: string,
  content: string,
  expectedBaseVersion?: string,
) {
  return writeMemoryDocumentAtomic(fixtureValue.deps, {
    scope: fixtureValue.scope,
    relPath,
    content,
    ...(expectedBaseVersion !== undefined ? { expectedBaseVersion } : {}),
    actor: 'owner',
  });
}

describe('markdown memory FTS', () => {
  test('recalls English and contiguous CJK text, scopes project results, and rebuilds drifted indexes', () => {
    const f = fixture();
    write(f, 'MEMORY.md', '- 部署前先跑 pnpm test\n');
    write(f, 'memory/release.md', 'release train leaves on Friday\n');
    write(f, 'memory/ops.md', '数据库迁移必须备份\n');
    const projectScope = { teamId: f.scope.teamId, projectId: 'project-1' };
    writeMemoryDocumentAtomic(f.deps, {
      scope: projectScope,
      relPath: 'memory/project.md',
      content: 'project release checklist\n',
      actor: 'worker',
    });

    const chinese = executeMemorySearchTool(f.tools, {
      action: 'search',
      query: '数据库迁移',
    }) as { results: Array<{ path: string; lineRefs: string[]; snippet: string }> };
    expect(chinese.results.map((hit) => hit.path)).toContain('memory/ops.md');
    expect(chinese.results[0]?.lineRefs[0]).toMatch(/^L\d+#[0-9a-f]{8}$/);

    const english = executeMemorySearchTool(f.tools, {
      action: 'search',
      query: 'release train',
    }) as { results: Array<{ path: string }> };
    expect(english.results.map((hit) => hit.path)).toContain('memory/release.md');

    const project = executeMemorySearchTool(
      { ...f.tools, projectId: 'project-1' },
      { action: 'search', query: 'checklist', scope: { projectId: 'project-1' } },
    ) as { results: Array<{ path: string; projectId: string | null }> };
    expect(project.results.some((hit) => hit.projectId === 'project-1')).toBe(true);

    const drift = reconcileMemoryFts(f.db, f.dataDir, { teamId: f.scope.teamId });
    expect(drift.synced).toBe(0);
    const sqlite = (
      f.db as unknown as { $client: { prepare(sql: string): { run(...args: unknown[]): unknown } } }
    ).$client;
    sqlite.prepare('DELETE FROM memory_fts WHERE relPath = ?').run('memory/ops.md');
    const reconciled = reconcileMemoryFts(f.db, f.dataDir, { teamId: f.scope.teamId });
    expect(reconciled.synced).toBe(1);
    const rebuilt = rebuildMemoryIndex(f.db, f.dataDir, f.scope.teamId);
    expect(rebuilt.rebuilt).toBe(true);
  });

  test('journal files are hidden by default and searchable only when requested', () => {
    const f = fixture();
    appendMemoryJournal(f.deps, {
      scope: f.scope,
      month: '2026-03',
      entry: 'worker closed after deployment journal-only-token',
      actor: 'worker',
    });
    const hidden = executeMemorySearchTool(f.tools, {
      action: 'search',
      query: 'journal-only-token',
    }) as { results: unknown[] };
    expect(hidden.results).toEqual([]);
    const visible = executeMemorySearchTool(f.tools, {
      action: 'search',
      query: 'journal-only-token',
      scope: { includeJournal: true },
    }) as { results: Array<{ path: string }> };
    expect(visible.results.map((hit) => hit.path)).toContain('journal/2026-03.md');
  });

  test('redacts secrets before disk and FTS, enforces baseVersion CAS, retains versions, and restores snapshots', () => {
    const f = fixture();
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz';
    const created = executeMemoryWriteTool(f.tools, {
      op: 'create_file',
      path: 'secrets.md',
      text: `token ${secret}\n`,
      actor: 'owner',
    }) as { version: string; redacted: boolean; redactions: number };
    expect(created.redacted).toBe(true);
    expect(created.redactions).toBeGreaterThan(0);
    const current = readMemoryDocument(f.dataDir, f.scope, 'memory/secrets.md');
    expect(current?.content).not.toContain(secret);
    expect(current?.content).toContain('[REDACTED]');

    expect(() =>
      executeMemoryWriteTool(f.tools, {
        op: 'replace',
        path: 'memory/secrets.md',
        baseVersion: 'wrong-base',
        text: 'replacement',
        actor: 'owner',
      }),
    ).toThrowError(/stale memory base/);

    const replaced = executeMemoryWriteTool(f.tools, {
      op: 'replace',
      path: 'memory/secrets.md',
      baseVersion: created.version,
      text: 'replacement line\n',
      actor: 'owner',
    }) as { version: string };
    expect(replaced.version).not.toBe(created.version);

    const versions = executeMemorySearchTool(f.tools, {
      action: 'versions',
      path: 'memory/secrets.md',
    }) as { versions: Array<{ version: string }> };
    expect(versions.versions.map((version) => version.version)).toContain(created.version);

    const restored = executeMemoryWriteTool(f.tools, {
      op: 'restore',
      path: 'memory/secrets.md',
      version: created.version,
      baseVersion: replaced.version,
      actor: 'owner',
    }) as { version: string };
    expect(restored.version).toBe(created.version);
    const after = readMemoryDocument(f.dataDir, f.scope, 'memory/secrets.md');
    expect(after?.content).toBe(current?.content);
  });

  test('rejects traversal and unsafe paths before touching disk', () => {
    const f = fixture();
    for (const path of [
      '../escape.md',
      'memory/../escape.md',
      '/tmp/escape.md',
      'memory/foo\0bar.md',
      'memory/foo\\bar.md',
      '.hidden.md',
      'memory/.hidden.md',
      'memory/.versions',
    ]) {
      expect(() =>
        writeMemoryDocumentAtomic(f.deps, {
          scope: f.scope,
          relPath: path,
          content: 'escape',
          actor: 'owner',
        }),
      ).toThrowError(HttpError);
      expect(() =>
        executeMemorySearchTool(f.tools, {
          action: 'read',
          path,
        }),
      ).toThrowError(HttpError);
    }
  });

  test('blocks live and dangling symlink escapes in memory_write and memory_search', () => {
    const f = fixture();
    const outsideDir = mkdtempSync(join(tmpdir(), 'cairn-outside-'));
    cleanups.push(() => rmSync(outsideDir, { recursive: true, force: true }));
    const outsideFile = join(outsideDir, 'secret.txt');
    writeFileSync(outsideFile, 'outside-secret\n', 'utf8');

    const root = memoryScopeRoot(f.dataDir, f.scope);
    mkdirSync(join(root, 'memory'), { recursive: true });
    symlinkSync(outsideFile, join(root, 'memory', 'live-escape.md'));
    symlinkSync(join(outsideDir, 'nonexistent.txt'), join(root, 'memory', 'dangling-escape.md'));

    expect(() =>
      executeMemorySearchTool(f.tools, { action: 'read', path: 'memory/live-escape.md' }),
    ).toThrowError(HttpError);
    expect(() =>
      executeMemoryWriteTool(f.tools, {
        op: 'create_file',
        path: 'memory/live-escape.md',
        text: 'overwrite',
        actor: 'owner',
      }),
    ).toThrowError(HttpError);
    expect(() =>
      executeMemoryWriteTool(f.tools, {
        op: 'create_file',
        path: 'memory/dangling-escape.md',
        text: 'overwrite',
        actor: 'owner',
      }),
    ).toThrowError(HttpError);

    const listed = executeMemorySearchTool(f.tools, { action: 'list' }) as {
      documents: Array<{ path: string }>;
    };
    expect(listed.documents.map((d) => d.path)).not.toContain('memory/live-escape.md');
    expect(listed.documents.map((d) => d.path)).not.toContain('memory/dangling-escape.md');
  });

  test('neutralizes hostile FTS5 query syntax and huge queries without crashing', () => {
    const f = fixture();
    write(f, 'memory/fts.md', 'or and not near title secret release checklist\n');

    const hostileQueries = [
      'OR',
      'AND',
      'NOT',
      'NEAR',
      'NEAR/5',
      'title:secret OR (release* AND -checklist) NEAR/3 "foo" ^start',
      '*** --- "" () : ^',
      '((()))',
      'release\0checklist',
      Array.from({ length: 2000 }, (_, i) => `term${i}`).join(' '),
    ];

    for (const query of hostileQueries) {
      expect(() => executeMemorySearchTool(f.tools, { action: 'search', query })).not.toThrow();
    }
    expect(memoryFtsMatchQuery('OR AND NOT NEAR * - " : ^ ()')).toBe('"near"');
    expect(memoryFtsMatchQuery('OR AND NOT')).toBe('"or" OR "and" OR "not"');
    const hit = executeMemorySearchTool(f.tools, {
      action: 'search',
      query: 'title:secret OR (release* AND -checklist) NEAR/3 "foo" ^start',
    }) as { results: Array<{ path: string }> };
    expect(hit.results.map((r) => r.path)).toContain('memory/fts.md');
  });

  test('handles concurrent baseVersion CAS races and secret redaction edge cases', async () => {
    const f = fixture();
    const created = executeMemoryWriteTool(f.tools, {
      op: 'create_file',
      path: 'edge-secrets.md',
      text: [
        'auth1: Bearer short123',
        'auth2: Bearer: "quoted-bearer-token"',
        `key1: ${['sk', 'short1234567'].join('-')}`,
        `key2: ${['sk', 'abcdefghijklmnopqrstuvwxyz'].join('-')}`,
        'url: https://alice:s3cr3tPass@example.com/repo.git',
      ].join('\n'),
      actor: 'owner',
    }) as { version: string; redacted: boolean; redactions: number };

    expect(created.redacted).toBe(true);
    expect(created.redactions).toBeGreaterThanOrEqual(5);
    const saved = readMemoryDocument(f.dataDir, f.scope, 'memory/edge-secrets.md')?.content ?? '';
    expect(saved).not.toContain('short123');
    expect(saved).not.toContain('quoted-bearer-token');
    expect(saved).not.toContain('sk-short1234567');
    expect(saved).not.toContain('sk-abcdefghijklmnopqrstuvwxyz');
    expect(saved).not.toContain('s3cr3tPass');
    expect(saved).toContain('https://[REDACTED]@example.com/repo.git');

    const results = await Promise.allSettled([
      Promise.resolve().then(() =>
        executeMemoryWriteTool(f.tools, {
          op: 'replace',
          path: 'memory/edge-secrets.md',
          baseVersion: created.version,
          text: 'winner\n',
          actor: 'owner',
        }),
      ),
      Promise.resolve().then(() =>
        executeMemoryWriteTool(f.tools, {
          op: 'replace',
          path: 'memory/edge-secrets.md',
          baseVersion: created.version,
          text: 'loser\n',
          actor: 'owner',
        }),
      ),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const readRes = executeMemorySearchTool(f.tools, {
      action: 'read',
      path: 'memory/edge-secrets.md',
    }) as { totalLines: number };
    expect(readRes.totalLines).toBe(2);
  });

  test('rename carries protected owner lines to the destination', () => {
    const f = fixture();
    const ownerLine = '- owner-approved deploy rule';
    const created = executeMemoryWriteTool(f.tools, {
      op: 'create_file',
      path: 'deploy-rules.md',
      text: `${ownerLine}\n`,
      actor: 'owner',
    }) as { version: string };
    const renamed = executeMemoryWriteTool(f.tools, {
      op: 'rename',
      path: 'memory/deploy-rules.md',
      destination: 'release-rules.md',
      baseVersion: created.version,
      actor: 'coordinator',
    }) as { version: string };

    let conflict: unknown;
    try {
      executeMemoryWriteTool(f.tools, {
        op: 'replace',
        path: 'memory/release-rules.md',
        baseVersion: renamed.version,
        text: '- coordinator-only note\n',
        actor: 'coordinator',
      });
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toMatchObject({ status: 409 });
    expect((conflict as Error).message).toContain(ownerLine);
    expect(readMemoryDocument(f.dataDir, f.scope, 'memory/release-rules.md')?.content).toBe(
      `${ownerLine}\n`,
    );

    const kept = executeMemoryWriteTool(f.tools, {
      op: 'replace',
      path: 'memory/release-rules.md',
      baseVersion: renamed.version,
      text: `${ownerLine}\n- coordinator-only note\n`,
      actor: 'coordinator',
    }) as { changed: boolean };
    expect(kept.changed).toBe(true);
  });

  test('coordinator delete moves content into _removed.md trash and removes live file', () => {
    const f = fixture('team-s78-delete');
    const created = executeMemoryWriteTool(f.tools, {
      op: 'create_file',
      path: 'memory/a.md',
      text: 'important-deleted-fact-s78\n',
      actor: 'coordinator',
    }) as { version: string };

    const deleted = executeMemoryWriteTool(f.tools, {
      op: 'delete',
      path: 'memory/a.md',
      baseVersion: created.version,
      actor: 'coordinator',
    }) as { deleted: boolean };
    expect(deleted.deleted).toBe(true);

    expect(readMemoryDocument(f.dataDir, f.scope, 'memory/a.md')).toBeNull();
    const trash = readMemoryDocument(f.dataDir, f.scope, MEMORY_REMOVED_FILE);
    expect(trash).not.toBeNull();
    expect(trash?.content).toContain('important-deleted-fact-s78');
    expect(trash?.content).toContain('memory/a.md');
  });

  test('writing a 30 KB MEMORY.md rotates it deterministically at 25 KB into _removed.md', () => {
    const f = fixture('team-s78-rotate');
    const lines = Array.from(
      { length: 400 },
      (_, idx) => `- entry_${String(idx).padStart(3, '0')}: ${'x'.repeat(70)}`,
    );
    const bigContent = `${lines.join('\n')}\n`;
    expect(Buffer.byteLength(bigContent, 'utf8')).toBeGreaterThan(30 * 1024);

    const written = executeMemoryWriteTool(f.tools, {
      op: 'create_file',
      path: 'MEMORY.md',
      text: bigContent,
      actor: 'coordinator',
    }) as { version: string };

    const live = readMemoryDocument(f.dataDir, f.scope, 'MEMORY.md');
    expect(live).not.toBeNull();
    expect(Buffer.byteLength(live!.content, 'utf8')).toBeLessThanOrEqual(25 * 1024);
    expect(live!.content).toContain('entry_399');
    expect(live!.content).not.toContain('entry_000');
    expect(written.version).toBe(live!.sha256);

    const trash = readMemoryDocument(f.dataDir, f.scope, MEMORY_REMOVED_FILE);
    expect(trash).not.toBeNull();
    expect(trash?.content).toContain('entry_000');
  });

  test('boundMemoryPrompt truncates over-budget multi-byte UTF-8 without replacement characters', () => {
    const cjk = '中文记忆内容'.repeat(2000);
    expect(Buffer.byteLength(cjk, 'utf8')).toBeGreaterThan(25 * 1024);
    const bounded = boundMemoryPrompt(cjk);
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(25 * 1024);
    expect(bounded.includes('\uFFFD')).toBe(false);
  });

  test('applies relative exponential recencyBoost so newer longer supersession docs outrank older obsolete docs (#7023)', () => {
    const f = fixture('team-recency-decay');
    const oldDoc = write(f, 'memory/old-deploy.md', 'billing proxy deploy port 8080\n').document;
    const newDoc = write(
      f,
      'memory/new-deploy.md',
      'billing proxy deploy port updated to 9443 after migrating off the legacy staging listener with additional health checks and canary monitoring notes\n',
    ).document;

    const oldDate = new Date('2026-10-01T00:00:00Z');
    const newDate = new Date('2026-11-14T00:00:00Z'); // 44 days newer
    utimesSync(oldDoc.absPath, oldDate, oldDate);
    utimesSync(newDoc.absPath, newDate, newDate);
    reconcileMemoryFts(f.db, f.dataDir, { teamId: f.scope.teamId });

    const { hits } = searchMemoryFts(f.db, {
      teamId: f.scope.teamId,
      query: 'billing proxy deploy port',
      limit: 5,
    });
    expect(hits.map((h) => h.relPath)).toEqual(['memory/new-deploy.md', 'memory/old-deploy.md']);
    expect(hits[0]?.score ?? 0).toBeLessThan(hits[1]?.score ?? 0);
    // Relative score advantage over 44 days must be substantial (far above the old ~3.8e-7 bug).
    expect((hits[0]?.score ?? 0) / (hits[1]?.score ?? -1)).toBeGreaterThan(1.15);

    // projectBoost (1.25) still outranks max recencyBoost (0.75) for scoped project hits.
    const projectScope = { teamId: f.scope.teamId, projectId: 'project-recency' };
    const oldProjectDoc = writeMemoryDocumentAtomic(f.deps, {
      scope: projectScope,
      relPath: 'memory/project-deploy.md',
      content: 'billing proxy deploy port 7443\n',
      actor: 'owner',
    }).document;
    utimesSync(
      oldProjectDoc.absPath,
      new Date('2025-01-01T00:00:00Z'),
      new Date('2025-01-01T00:00:00Z'),
    );
    reconcileMemoryFts(f.db, f.dataDir, { teamId: f.scope.teamId });

    const scoped = searchMemoryFts(f.db, {
      teamId: f.scope.teamId,
      projectId: 'project-recency',
      query: 'billing proxy deploy port',
      limit: 5,
    });
    expect(scoped.hits[0]?.relPath).toBe('memory/project-deploy.md');
  });

  test('coverage reranking lifts multi-term matches over repetitive distractors and penalizes superseded docs', () => {
    const f = fixture('team-coverage-superseded');
    write(
      f,
      'memory/distractor.md',
      'coffee coffee coffee coffee coffee coffee machine schedule\n',
    );
    write(f, 'memory/answer.md', 'ian has a peanut allergy when ordering coffee drinks\n');
    write(f, 'memory/stale-allergy.md', '- [deprecated] peanut allergy coffee rule\n');
    reconcileMemoryFts(f.db, f.dataDir, { teamId: f.scope.teamId });

    const res = executeMemorySearchTool(f.tools, {
      action: 'search',
      query: 'What nut peanut allergy for coffee?',
    }) as {
      results: Array<{ path: string; updatedDate: string; superseded: boolean }>;
      guidance?: string;
    };
    expect(res.results[0]?.path).toBe('memory/answer.md');
    expect(res.results[0]?.superseded).toBe(false);
    expect(res.results[0]?.updatedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const staleHit = res.results.find((r) => r.path === 'memory/stale-allergy.md');
    expect(staleHit?.superseded).toBe(true);
    expect(res.results.indexOf(staleHit!)).toBeGreaterThan(0);
    expect(res.guidance).toContain('updatedDate');

    const empty = executeMemorySearchTool(f.tools, {
      action: 'search',
      query: 'nonexistent-zebra-token-9876',
    }) as { results: unknown[]; hint?: string };
    expect(empty.results).toEqual([]);
    expect(empty.hint).toContain('action="list"');
  });

  test('stem matching, normalized BM25 recency for CJK rollbacks, and archive soft demotion', () => {
    const f = fixture('team-v2-retrieval');
    write(
      f,
      'memory/allergy.md',
      'Owner is allergic to hazelnuts when ordering oat milk drinks.\n',
    );
    write(
      f,
      'memory/archive-allergy.md',
      'Legacy archive: old allergy ordering note for sandbox.\n',
    );
    const oldPort = write(f, 'memory/port-old.md', '网关健康检查监听端口为 9443。\n').document;
    const newPort = write(
      f,
      'memory/port-new.md',
      '因旧代理已下线，网关健康检查端口已回滚至 9443，废弃 8443 与 7443。\n',
    ).document;
    utimesSync(oldPort.absPath, new Date('2026-09-01T10:00:00Z'), new Date('2026-09-01T10:00:00Z'));
    utimesSync(newPort.absPath, new Date('2026-11-20T10:00:00Z'), new Date('2026-11-20T10:00:00Z'));
    for (let i = 0; i < 6; i += 1) {
      write(f, `memory/background-${i}.md`, `无关背景笔记 ${i}，记录前端打包与文档站构建。\n`);
    }
    reconcileMemoryFts(f.db, f.dataDir, { teamId: f.scope.teamId });

    const allergyHits = searchMemoryFts(f.db, {
      teamId: f.scope.teamId,
      query: 'What nut allergy should I keep in mind when ordering drinks?',
      limit: 5,
    });
    expect(allergyHits.hits[0]?.relPath).toBe('memory/allergy.md');

    const sandboxQueryHits = searchMemoryFts(f.db, {
      teamId: f.scope.teamId,
      query: 'legacy archive allergy sandbox',
      limit: 5,
    });
    expect(sandboxQueryHits.hits[0]?.relPath).toBe('memory/archive-allergy.md');

    const cjkRollbackHits = searchMemoryFts(f.db, {
      teamId: f.scope.teamId,
      query: '当前网关健康检查监听哪个端口？',
      limit: 5,
    });
    expect(cjkRollbackHits.hits[0]?.relPath).toBe('memory/port-new.md');
  });
});
