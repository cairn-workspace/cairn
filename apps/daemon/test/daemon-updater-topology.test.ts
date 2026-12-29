import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveDaemonDiskPaths } from '../src/machine/paths.js';
import { BOOTSTRAP_PROTOCOL } from '../src/updater/shim.js';

const daemonSrcDir = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

describe('daemon updater and machine/paths topology (#8186)', () => {
  it('places self-update modules under updater/ and disk paths under machine/', () => {
    const expectedFiles = [
      'updater/index.ts',
      'updater/bootstrap.ts',
      'updater/shim.ts',
      'updater/archive.ts',
      'updater/escape-guard.ts',
      'updater/install.ts',
      'updater/report.ts',
      'updater/state.ts',
      'machine/paths.ts',
    ];
    for (const rel of expectedFiles) {
      expect(existsSync(join(daemonSrcDir, rel))).toBe(true);
    }

    const retiredPaths = [
      'self-update',
      'self-update.ts',
      'self-update-bootstrap.ts',
      'self-update-shim.ts',
      'paths.ts',
    ];
    for (const rel of retiredPaths) {
      expect(existsSync(join(daemonSrcDir, rel))).toBe(false);
    }

    expect(BOOTSTRAP_PROTOCOL).toBeTruthy();
    expect(resolveDaemonDiskPaths({ env: {}, home: '/tmp/home' }).cairnHome).toContain('.cairn');
  });
});
