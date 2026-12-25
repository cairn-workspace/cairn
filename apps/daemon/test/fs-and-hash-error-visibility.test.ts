import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    chmodSync: ((
      path: Parameters<typeof actual.chmodSync>[0],
      mode: Parameters<typeof actual.chmodSync>[1],
    ) => {
      if (String(path).endsWith('blocked-mode.txt')) {
        throw new Error('EPERM: chmod blocked');
      }
      return actual.chmodSync(path, mode);
    }) as typeof actual.chmodSync,
  };
});

import { writeFileIfChanged } from '../src/skills-mcp-sync/fs-and-hash.js';

describe('skills-mcp-sync fs-and-hash error visibility (#6365)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns when writeFileIfChanged fails to chmod on initial write and unchanged rewrite', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = mkdtempSync(join(tmpdir(), 'cairn-fs-hash-test-'));
    dirs.push(dir);
    const filePath = join(dir, 'blocked-mode.txt');

    writeFileIfChanged(filePath, 'hello', 0o600);
    writeFileIfChanged(filePath, 'hello', 0o600);

    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('skills-mcp-sync');
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('EPERM: chmod blocked');
  });
});
