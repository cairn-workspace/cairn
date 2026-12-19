import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { runWorkspaceHook, WorkspaceHookError } from '../src/workspace-hooks.js';
import { testTempDir } from './test-temp-dir.js';

function writeHook(dir: string, name: 'setup' | 'resume', body: string): void {
  const agentsDir = join(dir, '.agents');
  mkdirSync(agentsDir, { recursive: true });
  const path = join(agentsDir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

describe.skipIf(process.platform === 'win32')(
  'workspace hook timeout pipe-hang & exit-0 misclassification (#5903)',
  () => {
    test('child keeping stdout open after hook exits 0 is classified as timeout, not ok', async () => {
      const root = testTempDir('cairn-hook-timeout-a-');
      writeHook(root, 'setup', '#!/bin/sh\nsleep 10 &\nexit 0\n');
      let caught: unknown = null;
      try {
        await runWorkspaceHook({
          cwd: root,
          name: 'setup',
          credentials: null,
          timeoutMs: 200,
          log: () => {},
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(WorkspaceHookError);
      expect((caught as WorkspaceHookError).note.status).toBe('timeout');
      expect((caught as WorkspaceHookError).note.exitCode).toBeNull();
    });

    test('setsid grandchild keeping stdout open settles as timeout promptly without hanging', async () => {
      const root = testTempDir('cairn-hook-timeout-b-');
      writeHook(root, 'resume', '#!/bin/sh\nsetsid sleep 3 &\nexit 0\n');
      const started = Date.now();
      let caught: unknown = null;
      try {
        await runWorkspaceHook({
          cwd: root,
          name: 'resume',
          credentials: null,
          timeoutMs: 150,
          log: () => {},
        });
      } catch (err) {
        caught = err;
      }
      const elapsed = Date.now() - started;
      expect(caught).toBeInstanceOf(WorkspaceHookError);
      expect((caught as WorkspaceHookError).note.status).toBe('timeout');
      expect(elapsed).toBeLessThan(1200);
    });
  },
);
