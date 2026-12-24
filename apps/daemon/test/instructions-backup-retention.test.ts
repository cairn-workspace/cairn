import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { backupGlobalInstructionFile } from '../src/skills-mcp-sync/instructions-and-cleanup.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-instr-backup-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('backupGlobalInstructionFile retention (#6571)', () => {
  it('deduplicates identical content and retains only the 3 most recent backups per filename', () => {
    const home = makeTempHome();
    const backupDir = join(home, '.cairn', 'backups', 'instructions');

    // Write 5 distinct versions of AGENTS.md with strictly increasing timestamps
    const versions = ['v1', 'v2', 'v3', 'v4', 'v5'];
    for (let i = 0; i < versions.length; i += 1) {
      backupGlobalInstructionFile(home, '/tmp/AGENTS.md', `content-${versions[i]}`, {
        nowMs: 1_700_000_000_000 + i * 1000,
      });
    }
    // Duplicate of v5 should be a no-op
    backupGlobalInstructionFile(home, '/tmp/AGENTS.md', 'content-v5', {
      nowMs: 1_700_000_009_000,
    });

    const agentsFiles = readdirSync(backupDir)
      .filter((f) => f.includes('-AGENTS.md-'))
      .sort();
    expect(agentsFiles).toHaveLength(3);
    // Must keep the 3 newest timestamps (2000, 3000, 4000) and prune 0 and 1000
    expect(agentsFiles.map((f) => f.split('-')[0])).toEqual([
      '1700000002000',
      '1700000003000',
      '1700000004000',
    ]);

    // Backups for a different filename (CLAUDE.md) must have an independent 3-file budget
    for (let i = 0; i < 4; i += 1) {
      backupGlobalInstructionFile(home, '/tmp/CLAUDE.md', `claude-${i}`, {
        nowMs: 1_700_000_100_000 + i * 1000,
      });
    }
    const allFiles = readdirSync(backupDir);
    expect(allFiles.filter((f) => f.includes('-AGENTS.md-'))).toHaveLength(3);
    expect(allFiles.filter((f) => f.includes('-CLAUDE.md-'))).toHaveLength(3);
  });
});
