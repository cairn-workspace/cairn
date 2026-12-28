import { describe, expect, test } from 'vitest';
import type { BuildDeps } from '../src/services/tasks/build-core.js';
import { sweepZombieQueuedTodos } from '../src/services/tasks/builds.js';

describe('builds service', () => {
  test('sweepZombieQueuedTodos returns empty default', () => {
    const fakeDeps = {} as BuildDeps;
    expect(sweepZombieQueuedTodos(fakeDeps, 1234)).toBe(0);
  });
});
