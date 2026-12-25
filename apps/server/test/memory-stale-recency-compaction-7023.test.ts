import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { buildDeterministicCompactionSummary } from '../src/services/conversations/compaction-summary.js';
import { consolidateDocumentContent } from '../src/services/memory/memory-autodream-consolidate.js';
import { extractMemorySubjectKey } from '../src/services/memory/memory-conflict.js';
import {
  isStaleMemoryLine,
  type MemoryDiskFile,
} from '../src/services/memory/memory-file-layout.js';
import { writeMemoryDocumentAtomic } from '../src/services/memory/memory-files.js';
import { rebuildMemoryIndex, searchMemoryFts } from '../src/services/memory/memory-index.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe('memory stale supersession, recency decay, and compaction constraints (#7023)', () => {
  it('preserves active supersession rules while pruning genuinely stale lines', () => {
    const activeRule = '- 桌面自动化：统一采用 cua-driver，已废弃旧方案 agent-desktop。';
    const activeMigration = '- 数据库已迁移到 PostgreSQL，不再使用 SQLite。';
    const obsoleteUnbracketed = '- 旧方案 agent-desktop 已废弃';
    const obsoleteBracketed = '- [已废弃] 桌面自动化旧方案 agent-desktop';
    const obsoleteStrikethrough = '- ~~旧方案 agent-desktop~~';

    expect(extractMemorySubjectKey(activeRule)).toBe('桌面自动化');

    expect(isStaleMemoryLine(activeRule)).toBe(false);
    expect(isStaleMemoryLine(activeMigration)).toBe(false);
    expect(isStaleMemoryLine(obsoleteUnbracketed)).toBe(true);
    expect(isStaleMemoryLine(obsoleteBracketed)).toBe(true);
    expect(isStaleMemoryLine(obsoleteStrikethrough)).toBe(true);
    expect(isStaleMemoryLine('- [deprecated] legacy tool')).toBe(true);

    const content = [
      '# Policy',
      activeRule,
      activeMigration,
      obsoleteUnbracketed,
      obsoleteBracketed,
      obsoleteStrikethrough,
    ].join('\n');
    const doc: MemoryDiskFile = {
      docKey: 'team:t1:memory/policy.md',
      teamId: 't1',
      projectId: null,
      agentId: null,
      scope: 'team',
      relPath: 'memory/policy.md',
      absPath: '/tmp/policy.md',
      kind: 'topic',
      title: 'policy.md',
      content,
      sha256: '0'.repeat(64),
      size: Buffer.byteLength(content),
      mtimeMs: Date.now(),
      updatedAt: Date.now(),
    };
    const consolidated = consolidateDocumentContent(doc, new Set(), Date.now(), 200, 25 * 1024);

    expect(consolidated.content).toContain(activeRule);
    expect(consolidated.content).toContain(activeMigration);
    expect(consolidated.content).not.toContain(obsoleteUnbracketed);
    expect(consolidated.content).not.toContain(obsoleteBracketed);
    expect(consolidated.content).not.toContain(obsoleteStrikethrough);
    expect(consolidated.stalePruned).toBe(3);
  });

  it('ranks a newer longer supersession document above an older shorter obsolete document via exponential recency decay', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cairn-memory-recency-'));
    const db = openMemoryDb();
    cleanups.push(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    const teamId = 'team-recency-7023';
    const scope = { teamId, projectId: null };
    const nowMs = Date.now();
    const olderMs = nowMs - 44 * 86_400_000;

    const oldWrite = writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/desktop-old.md',
        content: '# Desktop\n- desktop automation uses agent-desktop driver\n',
      },
    );
    const newWrite = writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: 'memory/desktop-new.md',
        content: [
          '# Desktop Automation Architecture Decision Record',
          '- desktop automation now standardizes on cua-driver across macOS, Linux, and Windows hosts.',
          '- Previous experiments with agent-desktop caused flaky window focus, slow screenshot capture, and inconsistent accessibility tree traversal during long multi-step workflows.',
          '- Migration checklist covers daemon worker pools, health checks, rollback switches, telemetry counters, and CI verification suites.',
        ].join('\n'),
      },
    );

    utimesSync(oldWrite.document.absPath, olderMs / 1000, olderMs / 1000);
    utimesSync(newWrite.document.absPath, nowMs / 1000, nowMs / 1000);
    rebuildMemoryIndex(db, dataDir, teamId);

    const result = searchMemoryFts(db, {
      teamId,
      query: 'desktop automation',
      limit: 10,
    });

    expect(result.hits.length).toBeGreaterThanOrEqual(2);
    expect(result.hits[0]?.relPath).toBe('memory/desktop-new.md');
    const newerHit = result.hits.find((h) => h.relPath === 'memory/desktop-new.md');
    const olderHit = result.hits.find((h) => h.relPath === 'memory/desktop-old.md');
    expect(newerHit).toBeDefined();
    expect(olderHit).toBeDefined();
    expect((olderHit?.score ?? 0) - (newerHit?.score ?? 0)).toBeGreaterThan(0.1);
  });

  it('retains opening intent, all constraint-bearing turns past turn 4, and recent turns in deterministic compaction', () => {
    const longRollbackConstraint =
      '第 8 轮回滚命令：生产发布异常时必须立即执行 git revert HEAD --no-edit && pnpm --filter @cairn/server build && systemctl restart cairn-server，同时保留 /var/log/cairn/release-2026-12-31.log 供负责人 @xmon 复盘，严禁直接 git reset --hard 覆盖远端历史记录。';

    const userLines = [
      '第 1 轮开场目标：梳理本周记忆系统与压缩管线稳定性修复计划',
      '第 2 轮普通讨论：先看下背景日志有没有异常波动',
      '第 3 轮普通讨论：嗯看起来大部分请求都挺平稳的',
      '第 4 轮普通讨论：那我们继续往下核对一下常规步骤',
      '第 5 轮端口约束：服务监听端口必须固定在 :8787，严禁修改主仓 /home/xmon/Code/AgentProjects/cairn',
      '第 6 轮负责人与路径：由负责人 @xmon 审批 apps/server/src/services/memory/memory-index.ts 变更',
      '第 7 轮截止时间：所有回归测试必须在 2026-12-31 截止前完成并通过',
      longRollbackConstraint,
      '第 5 轮端口约束：服务监听端口必须固定在 :8787，严禁修改主仓 /home/xmon/Code/AgentProjects/cairn',
      '第 9 轮普通讨论：好的明白了',
      '第 10 轮最新进展：现在准备进入最后一步验证并出报告',
    ];

    const summary = buildDeterministicCompactionSummary({
      transcriptLines: [],
      userLines,
      assistantLines: ['已记录全部约束与回滚步骤'],
      tasks: [],
      pending: [],
      clues: [],
      memoryCount: 0,
      startAt: 1_000,
      endAt: 2_000,
      messageCount: userLines.length + 1,
    });

    const combined = summary.narrative.map((item) => item.text).join('\n');
    expect(combined).toContain('第 1 轮开场目标');
    expect(combined).toContain(':8787');
    expect(combined).toContain('严禁修改主仓');
    expect(combined).toContain('@xmon');
    expect(combined).toContain('apps/server/src/services/memory/memory-index.ts');
    expect(combined).toContain('2026-12-31 截止');
    expect(combined).toContain('git revert HEAD --no-edit');
    expect(combined).toContain('严禁直接 git reset --hard');
    expect(combined).toContain('第 10 轮最新进展');
    expect(summary.narrative.filter((item) => item.text.includes(':8787'))).toHaveLength(1);
    expect(summary.narrative.length).toBeLessThanOrEqual(30);
  });
});
