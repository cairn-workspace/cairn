import { describe, expect, test } from 'vitest';
import { githubRepoRefOf } from '../src/workspace/github-probe.js';
import { repoLabel } from '../src/workspace/index.js';

const BOUND_MS = 1_500;
const N = 160_000;

const hostile: [string, () => unknown][] = [
  ['clone address', () => githubRepoRefOf(`https://github.com/a${'/'.repeat(N)}x`)],
  ['repository label', () => repoLabel(`https://example.test/a${'/'.repeat(N)}x`)],
];

describe('daemon parsers stay linear on hostile text', () => {
  test.each(hostile)(
    '%s',
    (_name, run) => {
      const started = performance.now();
      run();
      expect(performance.now() - started).toBeLessThan(BOUND_MS);
    },
    300_000,
  );
});
