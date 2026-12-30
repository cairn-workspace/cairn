import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { foregroundRunnerOptions } from '../src/machine/cli-foreground-options.js';
import { loadDaemonConfig } from '../src/machine/config.js';
import { createDaemonLogger } from '../src/machine/log.js';
import { statePaths } from '../src/machine/state.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('cli-foreground-options', () => {
  it('builds foreground options with desktop-managed autoUpdate report', () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-cli-fg-'));
    tempDirs.push(home);
    const paths = statePaths(home);
    const config = loadDaemonConfig({ serverUrl: 'http://127.0.0.1:4199' });
    const logger = createDaemonLogger({ stdout: false });
    const ac = new AbortController();
    const opts = foregroundRunnerOptions({
      config,
      paths,
      logger,
      signal: ac.signal,
      managedByDesktop: true,
    });
    expect(opts.release?.autoUpdate()).toEqual({
      supported: false,
      state: 'unsupported',
      reason: 'managed-by-desktop',
    });
    expect(opts.worker?.adapter).toBeDefined();
  });
});
