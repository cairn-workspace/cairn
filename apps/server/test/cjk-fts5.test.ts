import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  buildBigramMatchQuery,
  buildTrigramMatchQuery,
  clearCjkDualFts,
  deleteCjkDualFts,
  dualFtsTableNames,
  searchCjkDualFts,
  tokenizeCjkBigrams,
  upsertCjkDualFts,
} from '../src/memory/cjk-fts5.js';
import { writeMemoryDocumentAtomic } from '../src/memory/memory-files.js';
import {
  rebuildMemoryIndex,
  reconcileMemoryFts,
  removeMemoryFileFromFts,
  searchMemoryFts,
} from '../src/memory/memory-index.js';
import { sqliteClientOf } from './helpers.js';
import { openMemoryDb } from './test-db.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('P2-6 cjk-fts5 dual index', () => {
  test('a fresh database opened through migrations already has the dual FTS tables', () => {
    const db = openMemoryDb();
    const sqlite = sqliteClientOf(db);
    cleanups.push(() => sqlite.close());

    const names = sqlite
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND name IN ('memory_fts_bigram', 'memory_fts_trigram', 'memory_fts_docmap')
         ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    expect(names.map((row) => row.name)).toEqual([
      'memory_fts_bigram',
      'memory_fts_docmap',
      'memory_fts_trigram',
    ]);
  });

  test('tokenizeCjkBigrams emits overlapping 2-char CJK bigrams and normalized ASCII tokens', () => {
    expect(tokenizeCjkBigrams('自动部署脚本 v2.0')).toEqual([
      '自动',
      '动部',
      '部署',
      '署脚',
      '脚本',
      'v2',
      '0',
    ]);
    expect(tokenizeCjkBigrams('记忆')).toEqual(['记忆']);
    expect(tokenizeCjkBigrams('ＦｕｌｌＷｉｄｔｈ 记忆')).toEqual(['fullwidth', '记忆']);
  });

  test('dual index creates contentless_delete=1 bigram + compact trigram tables and supports 2-char CJK search & delete', () => {
    const db = openMemoryDb();
    const sqlite = sqliteClientOf(db);
    cleanups.push(() => sqlite.close());

    const tables = dualFtsTableNames();
    const ddlBigram = sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'memory_fts_bigram'")
      .get() as { sql: string };
    const ddlTrigram = sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'memory_fts_trigram'")
      .get() as { sql: string };
    expect(ddlBigram.sql).toContain('contentless_delete=1');
    expect(ddlTrigram.sql).toContain("detail='none'");
    expect(ddlTrigram.sql).toContain('columnsize=0');

    upsertCjkDualFts(sqlite, {
      docKey: 'doc-1',
      title: '发布流程',
      content: '使用自动部署脚本发布到生产环境',
    });
    upsertCjkDualFts(sqlite, {
      docKey: 'doc-2',
      title: '团队记忆索引',
      content: '支持中文双字检索',
    });

    // 2-char Chinese searches hit longer Chinese strings
    expect(searchCjkDualFts(sqlite, '部署').map((h) => h.docKey)).toEqual(['doc-1']);
    expect(searchCjkDualFts(sqlite, '记忆').map((h) => h.docKey)).toEqual(['doc-2']);

    // 3+ char trigram hit
    expect(searchCjkDualFts(sqlite, '部署脚本').map((h) => h.docKey)).toEqual(['doc-1']);

    // Delete works cleanly with contentless_delete=1 via docmap rowid
    deleteCjkDualFts(sqlite, 'doc-1');
    expect(searchCjkDualFts(sqlite, '部署')).toEqual([]);
    expect(
      sqlite.prepare(`SELECT docKey FROM ${tables.docmap}`).all() as Array<{ docKey: string }>,
    ).toEqual([{ docKey: 'doc-2' }]);
  });

  test('dual search filters hits to the requested team', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cairn-cjk-fts-team-'));
    const db = openMemoryDb();
    const sqlite = sqliteClientOf(db);
    cleanups.push(() => {
      sqlite.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    const teamA = writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope: { teamId: 'team-a', projectId: null },
        relPath: 'memory/deployment-a.md',
        content: '# Team A\n\ndeployment runbook\n',
        actor: 'owner',
      },
    ).document;
    const teamB = writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope: { teamId: 'team-b', projectId: null },
        relPath: 'memory/deployment-b.md',
        content: '# Team B\n\ndeployment runbook\n',
        actor: 'owner',
      },
    ).document;

    expect(
      searchCjkDualFts(sqlite, 'deplo', 'memory_fts', 'team-a').map((hit) => hit.docKey),
    ).toEqual([teamA.docKey]);
    expect(
      searchCjkDualFts(sqlite, 'deplo', 'memory_fts', 'team-b').map((hit) => hit.docKey),
    ).toEqual([teamB.docKey]);
  });

  test('memory search hydrates dual-index hits without per-hit lookup queries', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cairn-cjk-fts-bulk-'));
    const db = openMemoryDb();
    const sqlite = sqliteClientOf(db);
    cleanups.push(() => {
      sqlite.close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    for (const relPath of ['memory/deploy-one.md', 'memory/deploy-two.md']) {
      writeMemoryDocumentAtomic(
        { db, dataDir },
        {
          scope: { teamId: 'team-bulk', projectId: null },
          relPath,
          content: '# Deployment\n\ndeployment runbook\n',
          actor: 'owner',
        },
      );
    }

    const originalPrepare = sqlite.prepare.bind(sqlite);
    let perHitLookups = 0;
    sqlite.prepare = ((sql: string) => {
      if (sql.includes('WHERE f.docKey = ?')) perHitLookups += 1;
      return originalPrepare(sql);
    }) as typeof sqlite.prepare;
    try {
      expect(
        searchMemoryFts(db, { teamId: 'team-bulk', query: 'deplo' })
          .hits.map((hit) => hit.relPath)
          .sort(),
      ).toEqual(['memory/deploy-one.md', 'memory/deploy-two.md']);
    } finally {
      sqlite.prepare = originalPrepare;
    }
    expect(perHitLookups).toBe(0);
  });

  test('memory-index.ts wired with cjk-fts5 hits 2-char Chinese queries on longer Chinese strings', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cairn-cjk-fts-'));
    const db = openMemoryDb();
    cleanups.push(() => {
      sqliteClientOf(db).close();
      rmSync(dataDir, { recursive: true, force: true });
    });

    const scope = { teamId: 'team-cjk', projectId: null };
    writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/deploy.md',
        content: '# 发布指南\n\n运行自动部署脚本完成上线\n',
        actor: 'owner',
      },
    );
    writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/recall.md',
        content: '# 检索说明\n\n团队记忆索引支持离线查询\n',
        actor: 'owner',
      },
    );

    const deployHits = searchMemoryFts(db, { teamId: 'team-cjk', query: '部署' });
    expect(deployHits.hits.map((h) => h.relPath)).toEqual(['memory/deploy.md']);

    const memoryHits = searchMemoryFts(db, { teamId: 'team-cjk', query: '记忆' });
    expect(memoryHits.hits.map((h) => h.relPath)).toEqual(['memory/recall.md']);

    const rebuilt = rebuildMemoryIndex(db, dataDir, 'team-cjk');
    expect(rebuilt.rebuilt).toBe(true);
    expect(
      searchMemoryFts(db, { teamId: 'team-cjk', query: '部署' }).hits.map((h) => h.relPath),
    ).toEqual(['memory/deploy.md']);

    removeMemoryFileFromFts(db, scope, 'memory/deploy.md');
    expect(searchMemoryFts(db, { teamId: 'team-cjk', query: '部署' }).hits).toEqual([]);

    const reconciled = reconcileMemoryFts(db, dataDir, { teamId: 'team-cjk' });
    expect(reconciled.synced).toBe(1);
    expect(
      searchMemoryFts(db, { teamId: 'team-cjk', query: '部署' }).hits.map((h) => h.relPath),
    ).toEqual(['memory/deploy.md']);
  });

  test('query builders enforce MAX_QUERY_TERMS caps, 3-char trigram boundaries, clearCjkDualFts modes, and deterministic docKey tie-breaking', () => {
    const seventyWords = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ');
    expect(buildBigramMatchQuery(seventyWords).split(' OR ')).toHaveLength(64);

    expect(buildTrigramMatchQuery('abc')).toBe('"abc"');
    expect(buildTrigramMatchQuery('abcd')).toBe('("abc" AND "bcd")');
    const longRun = Array.from({ length: 72 }, (_, i) => String.fromCharCode(97 + (i % 26))).join(
      '',
    );
    const longTrigramClause = buildTrigramMatchQuery(longRun);
    expect(longTrigramClause.startsWith('(') && longTrigramClause.endsWith(')')).toBe(true);
    expect(longTrigramClause.slice(1, -1).split(' AND ')).toHaveLength(64);

    const db = openMemoryDb();
    const sqlite = sqliteClientOf(db);
    cleanups.push(() => sqlite.close());

    upsertCjkDualFts(sqlite, {
      docKey: 'doc-z',
      title: '相同标题',
      content: '完全一致的检索测试内容',
    });
    upsertCjkDualFts(sqlite, {
      docKey: 'doc-a',
      title: '相同标题',
      content: '完全一致的检索测试内容',
    });
    expect(searchCjkDualFts(sqlite, '检索测试').map((h) => h.docKey)).toEqual(['doc-a', 'doc-z']);

    clearCjkDualFts(sqlite, ['doc-z']);
    expect(searchCjkDualFts(sqlite, '检索测试').map((h) => h.docKey)).toEqual(['doc-a']);

    clearCjkDualFts(sqlite);
    expect(searchCjkDualFts(sqlite, '检索测试')).toEqual([]);
  });

  test('reconcileMemoryFts backfills missing dual-FTS docmap entries and sweeps orphan docmap rows without touching other teams', () => {
    const db = openMemoryDb();
    const sqlite = sqliteClientOf(db);
    cleanups.push(() => sqlite.close());
    const dataDir = mkdtempSync(join(tmpdir(), 'cairn-cjk-reconcile-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const teamAScope = { teamId: 'team-a', projectId: null };
    const teamBScope = { teamId: 'team-b', projectId: null };
    writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope: teamAScope,
        relPath: 'memory/alpha.md',
        content: '# 架构升级\n\n支持双索引全文检索验证',
      },
    );
    writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope: teamBScope,
        relPath: 'memory/beta.md',
        content: '# 其他团队\n\n保留其他团队的检索记录',
      },
    );

    const alphaKey = (
      sqlite.prepare('SELECT docKey FROM memory_fts_meta WHERE teamId = ?').get('team-a') as {
        docKey: string;
      }
    ).docKey;
    clearCjkDualFts(sqlite, [alphaKey]);
    expect(searchCjkDualFts(sqlite, '双索引全文', 'memory_fts', 'team-a')).toEqual([]);

    upsertCjkDualFts(sqlite, {
      docKey: 'orphan-doc-key',
      title: '孤立索引',
      content: '已删除项目的残留中文词条',
    });
    expect(searchCjkDualFts(sqlite, '残留中文').map((h) => h.docKey)).toEqual(['orphan-doc-key']);

    const repaired = reconcileMemoryFts(db, dataDir, { teamId: 'team-a' });
    expect(repaired.synced).toBe(1);
    expect(repaired.removed).toBe(1);
    expect(
      searchCjkDualFts(sqlite, '双索引全文', 'memory_fts', 'team-a').map((h) => h.docKey),
    ).toEqual([alphaKey]);
    expect(searchCjkDualFts(sqlite, '残留中文')).toEqual([]);
    expect(searchCjkDualFts(sqlite, '其他团队', 'memory_fts', 'team-b')).toHaveLength(1);

    const secondPass = reconcileMemoryFts(db, dataDir, { teamId: 'team-a' });
    expect(secondPass.synced).toBe(0);
    expect(secondPass.removed).toBe(0);
  });
});
