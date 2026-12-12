import { describe, expect, test } from 'vitest';
import { oarWorkerSessionOptions } from '../src/session-options.js';

describe('oarWorkerSessionOptions', () => {
  test('always tombstones OLDPWD and PWD so worker shells never inherit runner launch directories', () => {
    const opts = oarWorkerSessionOptions({ cwd: '/tmp/worktree-a', runtime: 'pi' }, undefined);
    expect(opts.cwd).toBe('/tmp/worktree-a');
    expect(opts.env?.OLDPWD).toBeNull();
    expect(opts.env?.PWD).toBeNull();
  });
});
