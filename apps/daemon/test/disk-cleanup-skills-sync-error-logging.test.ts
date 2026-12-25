import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { brokenSymlinkEntries } from '../src/skills-mcp-sync/instructions-and-cleanup.js';
import { collectSkillFiles } from '../src/skills-mcp-sync/skills-directory.js';
import { statePaths } from '../src/state.js';
import { measureDiskCleanupGroups } from '../src/workspace/disk-cleanup.js';

const tempDirs: string[] = [];
const lockedDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-dcss-errlog-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of lockedDirs.splice(0)) {
    try {
      chmodSync(dir, 0o700);
    } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('disk-cleanup and skills-mcp-sync error logging (#6365)', () => {
  test('measureDiskCleanupGroups logs warning when log directory cannot be read', async () => {
    const home = makeTempDir();
    const paths = statePaths(home);
    const logDir = dirname(paths.daemonLog);
    mkdirSync(logDir, { recursive: true });
    chmodSync(logDir, 0o000);
    lockedDirs.push(logDir);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await measureDiskCleanupGroups({
      paths,
      reclaimableConversationIds: [],
      activeSessionIds: new Set(),
    });

    expect(warn).toHaveBeenCalledWith(
      '[disk-cleanup] failed to list log directory',
      expect.objectContaining({ logDir }),
    );
  });

  test('collectSkillFiles logs warning on non-ENOENT stat failure', () => {
    const parent = makeTempDir();
    const skillDir = join(parent, 'my-skill');
    mkdirSync(skillDir);
    chmodSync(parent, 0o400);
    lockedDirs.push(parent);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    collectSkillFiles(skillDir);

    expect(warn).toHaveBeenCalledWith(
      '[skills-directory] failed to stat skill root',
      expect.objectContaining({ rootReal: skillDir }),
    );
  });

  test('brokenSymlinkEntries logs warning when skill child lstat fails with EACCES', () => {
    const home = makeTempDir();
    const rootDir = join(home, '.codex', 'skills');
    mkdirSync(rootDir, { recursive: true });
    writeFileSync(join(rootDir, 'a-skill'), 'x', 'utf8');
    chmodSync(rootDir, 0o400);
    lockedDirs.push(rootDir);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    brokenSymlinkEntries(home, ['codex']);

    expect(warn).toHaveBeenCalledWith(
      '[instructions-cleanup] failed to inspect skill entry',
      expect.objectContaining({ fullPath: join(rootDir, 'a-skill') }),
    );
  });
});
