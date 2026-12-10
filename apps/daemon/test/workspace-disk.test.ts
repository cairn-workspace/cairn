import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { workspaceDiskFreeMb } from '../src/workspace-disk.js';

describe('workspaceDiskFreeMb', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('walks up to the nearest existing ancestor when the target directory does not exist yet', () => {
    const existingTmpDir = mkdtempSync(join(tmpdir(), 'cairn-workspace-disk-'));
    dirs.push(existingTmpDir);

    const freeMb = workspaceDiskFreeMb(join(existingTmpDir, 'not-yet-created', 'workspaces'));

    expect(freeMb).not.toBeNull();
    expect(freeMb).toBeGreaterThan(0);
  });
});
