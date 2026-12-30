import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ORPHAN_SPOOL_MAX_AGE_MS } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createHelperSpoolStore } from '../src/runtime/oar/helper-upload.js';
import { createOarLifecycleStore } from '../src/runtime/oar/lifecycle-store.js';
import { removeAccountDirInsideStore } from '../src/runtime/oar/runner-accounts/storage.js';

const tempDirs: string[] = [];
const lockedDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-oar-errlog-'));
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

describe('OAR runtime error logging (#6365)', () => {
  test('createOarLifecycleStore logs warning when orphan spool cleanup fails', () => {
    const home = makeTempDir();
    const spoolDir = join(home, 'oar', 'lifecycle');
    mkdirSync(spoolDir, { recursive: true });
    const orphan = join(spoolDir, 'old.unacked.jsonl');
    writeFileSync(orphan, '{}\n', 'utf8');
    const oldTime = new Date(Date.now() - ORPHAN_SPOOL_MAX_AGE_MS - 60_000);
    utimesSync(orphan, oldTime, oldTime);
    chmodSync(spoolDir, 0o500);
    lockedDirs.push(spoolDir);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    createOarLifecycleStore(home);

    expect(warn).toHaveBeenCalledWith(
      '[lifecycle-store] failed to clean orphan spool file',
      expect.objectContaining({ path: orphan }),
    );
  });

  test('createHelperSpoolStore logs warning when orphan spool cleanup fails', () => {
    const home = makeTempDir();
    const spoolDir = join(home, 'oar', 'helper-spool');
    mkdirSync(spoolDir, { recursive: true });
    const orphan = join(spoolDir, 'helper-old.jsonl');
    writeFileSync(orphan, '{}\n', 'utf8');
    const oldTime = new Date(Date.now() - ORPHAN_SPOOL_MAX_AGE_MS - 60_000);
    utimesSync(orphan, oldTime, oldTime);
    chmodSync(spoolDir, 0o500);
    lockedDirs.push(spoolDir);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    createHelperSpoolStore(home);

    expect(warn).toHaveBeenCalledWith(
      '[helper-upload] failed to clean orphan spool file',
      expect.objectContaining({ path: orphan }),
    );
  });

  test('removeAccountDirInsideStore logs warning when symlink unlink fails', () => {
    const home = makeTempDir();
    const acctDir = join(home, 'accounts', 'codex', 'acct-1');
    const subDir = join(acctDir, 'nested');
    mkdirSync(subDir, { recursive: true });
    const linkPath = join(subDir, 'dangling-link');
    symlinkSync(join(home, 'missing-target'), linkPath);
    chmodSync(subDir, 0o500);
    lockedDirs.push(subDir);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      removeAccountDirInsideStore(home, 'codex', 'acct-1');
    } catch {}

    expect(warn).toHaveBeenCalledWith(
      '[runner-accounts] failed to unlink symlink',
      expect.objectContaining({ fullPath: linkPath }),
    );
  });
});
