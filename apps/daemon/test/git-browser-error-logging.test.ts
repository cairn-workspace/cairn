import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { resolveUploadPaths } from '../src/machine/browser/browser-file-transfer.js';

const tempDirs: string[] = [];
const lockedDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-gb-errlog-'));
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

describe('browser-file-transfer error logging (#6365)', () => {
  test('resolveUploadPaths logs warning on non-ENOENT root realpath errors', async () => {
    const homeDir = makeTempDir();
    const downloads = join(homeDir, 'Downloads');
    mkdirSync(downloads, { recursive: true });
    const file = join(downloads, 'sample.txt');
    writeFileSync(file, 'hi', 'utf8');

    const parent = makeTempDir();
    const lockedTemp = join(parent, 'restricted-tmp');
    mkdirSync(lockedTemp);
    chmodSync(parent, 0o400);
    lockedDirs.push(parent);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const resolved = await resolveUploadPaths([file], { homeDir, tempDir: lockedTemp });
    expect(resolved).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      '[browser-file-transfer] failed to resolve allowed root',
      expect.objectContaining({ raw: lockedTemp }),
    );
  });
});
