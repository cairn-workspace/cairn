import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ProcessTree, SESSION_TREE_ENV } from '../src/machine/process-tree.js';

describe.skipIf(process.platform !== 'linux')('ProcessTree.kill with zombie children', () => {
  it('returns promptly without burning graceMs when the target exits into zombie Z state', async () => {
    const markerValue = `zombie-test-${process.pid}-${Date.now()}`;
    const parent = spawn(
      'python3',
      [
        '-c',
        [
          'import os, subprocess, time',
          'env = dict(os.environ)',
          `env[${JSON.stringify(SESSION_TREE_ENV)}] = ${JSON.stringify(markerValue)}`,
          "p = subprocess.Popen(['sleep', '60'], start_new_session=True, env=env)",
          'print(p.pid, flush=True)',
          'time.sleep(30)',
        ].join('\n'),
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );

    try {
      const childPid = await new Promise<number>((resolve, reject) => {
        let buf = '';
        parent.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          const line = buf.split('\n')[0]?.trim();
          if (line && /^\d+$/.test(line)) resolve(Number(line));
        });
        parent.once('error', reject);
        parent.once('exit', () => reject(new Error('helper parent exited before printing pid')));
      });

      const graceMs = 1200;
      const start = Date.now();
      await new ProcessTree(
        childPid,
        { env: SESSION_TREE_ENV, value: markerValue },
        graceMs,
      ).kill();
      const elapsedMs = Date.now() - start;

      const stat = readFileSync(`/proc/${childPid}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
      expect(state).toBe('Z');
      expect(elapsedMs).toBeLessThan(600);
    } finally {
      parent.kill('SIGKILL');
    }
  });
});
