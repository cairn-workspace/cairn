import { describe, expect, it } from 'vitest';
import { consolidateDocumentContent } from '../src/memory/memory-autodream-consolidate.js';
import type { MemoryDiskFile } from '../src/memory/memory-file-layout.js';

function makeDoc(content: string): MemoryDiskFile {
  const ts = Date.UTC(2026, 9, 10, 12, 0, 0);
  return {
    docKey: 'team-1::team::topics/ops.md',
    teamId: 'team-1',
    projectId: null,
    agentId: null,
    scope: 'team',
    relPath: 'topics/ops.md',
    absPath: '/tmp/memory/topics/ops.md',
    kind: 'topic',
    title: 'Ops',
    content,
    sha256: 'deadbeef',
    size: Buffer.byteLength(content, 'utf8'),
    mtimeMs: ts,
    updatedAt: ts,
  };
}

describe('consolidateDocumentContent canonical subject key extraction', () => {
  const now = Date.UTC(2026, 9, 10, 12, 0, 0);

  it('preserves distinct dated and timestamped bullets instead of pruning on date prefix', () => {
    const content = [
      '# Ops Timeline',
      '- 2026-10-01: Migrated billing DB to Postgres 16',
      '- 2026-10-01: Rotated staging TLS certificates',
      '- 2026-10-01 10:00: Deployed worker v1',
      '- 2026-10-01 10:30: Verified canary latency',
      '- 2026年10月1日: 完成东京节点灰度切换',
      '- 2026年10月1日: 清理过期缓存桶',
      '',
    ].join('\n');

    const result = consolidateDocumentContent(makeDoc(content), new Set(), now, 200, 64_000);

    expect(result.contradictionsPruned).toBe(0);
    expect(result.content).toContain('Migrated billing DB to Postgres 16');
    expect(result.content).toContain('Rotated staging TLS certificates');
    expect(result.content).toContain('Deployed worker v1');
    expect(result.content).toContain('Verified canary latency');
    expect(result.content).toContain('完成东京节点灰度切换');
    expect(result.content).toContain('清理过期缓存桶');
  });

  it('preserves distinct bullets containing URLs instead of matching https colon', () => {
    const content = [
      '# References',
      '- See https://docs.example.com/auth for OAuth setup',
      '- See https://docs.example.com/billing for Stripe webhooks',
      '',
    ].join('\n');

    const result = consolidateDocumentContent(makeDoc(content), new Set(), now, 200, 64_000);

    expect(result.contradictionsPruned).toBe(0);
    expect(result.content).toContain('https://docs.example.com/auth');
    expect(result.content).toContain('https://docs.example.com/billing');
  });

  it('prunes superseded contradictions across bolded and dated key-value bullets', () => {
    const content = [
      '# Service Config',
      '- **Database**: SQLite',
      '- Database: Postgres 16',
      '- [2026-10-01] API port: 8080',
      '- [2026-10-05] API port: 9090',
      '',
    ].join('\n');

    const result = consolidateDocumentContent(makeDoc(content), new Set(), now, 200, 64_000);

    expect(result.contradictionsPruned).toBe(2);
    expect(result.content).not.toContain('SQLite');
    expect(result.content).toContain('- Database: Postgres 16');
    expect(result.content).not.toContain('8080');
    expect(result.content).toContain('- [2026-10-05] API port: 9090');
  });
});
