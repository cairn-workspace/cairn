import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { writeMemoryDocumentAtomic } from '../src/services/memory/memory-files.js';
import { reconcileMemoryFts, searchMemoryFts } from '../src/services/memory/memory-index.js';
import { isNonAuthoritativeMemoryDoc } from '../src/services/memory/memory-stale-rules.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-mem-mh-xling-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function seedDocs(docs: Array<{ relPath: string; content: string }>) {
  const dataDir = makeTempDir();
  const db = openMemoryDb();
  const scope = { teamId: 'team-1' };
  for (const doc of docs) {
    writeMemoryDocumentAtomic(
      { db, dataDir },
      {
        scope,
        relPath: doc.relPath,
        content: doc.content,
        createOnly: true,
        actor: 'coordinator',
      },
    );
  }
  reconcileMemoryFts(db, dataDir, { teamId: 'team-1' });
  return { db, dataDir };
}

describe('cross-lingual and multi-hop memory retrieval', () => {
  test('retrieves EN multi-hop facts for a ZH query mentioning archive without un-demoting sandbox drills', () => {
    const { db } = seedDocs([
      {
        relPath: 'memory/e1.md',
        content:
          '# Storage\n\nProject Beacon writes nightly telemetry dumps into the warm-tier bucket.\n',
      },
      {
        relPath: 'memory/e2.md',
        content: '# Bucket\n\nThe warm-tier bucket is named beacon-warm-archive-us-2.\n',
      },
      {
        relPath: 'memory/drill.md',
        content:
          '# Drill\n\n历史演练记录：Beacon 项目夜间遥测归档在 qa-sandbox 沙箱环境临时使用端口 7120（非当前正式配置）。\n',
      },
      {
        relPath: 'memory/sandbox.md',
        content:
          '# Sandbox\n\nSandbox triage: Beacon 夜间遥测归档 failover on qa-sandbox using temporary endpoint 8240.\n',
      },
    ]);

    const { hits } = searchMemoryFts(db, {
      teamId: 'team-1',
      query: 'Beacon 项目的夜间遥测归档存在哪个存储桶里？',
      limit: 3,
    });

    const topPaths = hits.slice(0, 3).map((h) => h.relPath);
    expect(topPaths).toContain('memory/e1.md');
    expect(topPaths).toContain('memory/e2.md');
  });

  test('retrieves ZH multi-hop facts for a pure EN query via cross-lingual and bridge expansion', () => {
    const { db } = seedDocs([
      {
        relPath: 'memory/e1.md',
        content: '# Bastion\n\n堡垒机紧急审批必须经过值班安全负责人签字。\n',
      },
      {
        relPath: 'memory/e2.md',
        content: '# Oncall\n\n本月值班安全负责人是林峰（handle: @linfeng-sec）。\n',
      },
      {
        relPath: 'memory/noise.md',
        content: '# Noise\n\nSandbox triage: emergency bastion access test on qa-sandbox.\n',
      },
    ]);

    const { hits } = searchMemoryFts(db, {
      teamId: 'team-1',
      query: 'Who must approve emergency bastion access this month?',
      limit: 3,
    });

    const topPaths = hits.slice(0, 3).map((h) => h.relPath);
    expect(topPaths).toContain('memory/e1.md');
    expect(topPaths).toContain('memory/e2.md');
  });

  test('follows a 2-hop EN bridge when hop 2 shares no direct query entity with a ZH query', () => {
    const { db } = seedDocs([
      {
        relPath: 'memory/e1.md',
        content: '# Service\n\nService Quartz powers mobile push notifications for Asia.\n',
      },
      {
        relPath: 'memory/e2.md',
        content:
          '# Rotation\n\nThe Asia mobile push team routes pages through apac-alert-rotation.\n',
      },
      {
        relPath: 'memory/noise.md',
        content: '# Noise\n\nLegacy archive: old Quartz service runbook, not production.\n',
      },
    ]);

    const { hits } = searchMemoryFts(db, {
      teamId: 'team-1',
      query: '如果 Quartz 服务宕机，应该通知哪个值班排班表？',
      limit: 3,
    });

    const topPaths = hits.slice(0, 3).map((h) => h.relPath);
    expect(topPaths).toContain('memory/e1.md');
    expect(topPaths).toContain('memory/e2.md');
  });

  test('follows a 3-hop chain when intermediate and final hops share no direct query terms', () => {
    const { db } = seedDocs([
      {
        relPath: 'memory/h1.md',
        content: '# Track\n\nRelease track Borealis deploys via the prism-ingress pipeline.\n',
      },
      {
        relPath: 'memory/h2.md',
        content: '# Pipeline\n\nThe prism-ingress pipeline enforces canary check falcon-verify.\n',
      },
      {
        relPath: 'memory/h3.md',
        content: '# Check\n\nfalcon-verify runs exclusively on pool arm64-tokyo.\n',
      },
      {
        relPath: 'memory/noise.md',
        content: '# Noise\n\nWeekly standup notes for frontend storybook builds.\n',
      },
    ]);

    const { hits } = searchMemoryFts(db, {
      teamId: 'team-1',
      query: 'What pool does release track Borealis depend on?',
      limit: 3,
    });

    const topPaths = hits.slice(0, 3).map((h) => h.relPath);
    expect(topPaths).toContain('memory/h1.md');
    expect(topPaths).toContain('memory/h2.md');
    expect(topPaths).toContain('memory/h3.md');
  });

  test('keeps non-production sandbox and drill docs demoted when query mentions archive', () => {
    expect(
      isNonAuthoritativeMemoryDoc(
        'Sandbox triage: telemetry archive failover on qa-sandbox',
        'Harbor 项目的夜间遥测归档存在哪个存储桶里？',
      ),
    ).toBe(true);
    expect(
      isNonAuthoritativeMemoryDoc(
        '历史演练记录：遥测归档在沙箱环境临时使用（非当前正式配置）。',
        '夜间遥测归档存储桶',
      ),
    ).toBe(true);
    expect(
      isNonAuthoritativeMemoryDoc(
        'Legacy archive: old runbook, not production.',
        'telemetry archive',
      ),
    ).toBe(true);
    expect(
      isNonAuthoritativeMemoryDoc('Archived 2025 storage policy summary.', 'telemetry archive'),
    ).toBe(false);
  });
});
