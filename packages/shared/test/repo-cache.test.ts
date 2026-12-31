import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { repositoryCacheRefPrefix } from '../src/node/repo-cache.js';

describe('repositoryCacheRefPrefix', () => {
  test('normalizes GitHub URLs case-insensitively and hashes to refs/cairn/repositories/<sha256>', () => {
    const expected = `refs/cairn/repositories/${createHash('sha256').update('github.com/acme/widget').digest('hex')}`;
    expect(repositoryCacheRefPrefix('https://GitHub.com/Acme/Widget.git')).toBe(expected);
    expect(repositoryCacheRefPrefix('git@github.com:acme/widget.git')).toBe(expected);
    expect(repositoryCacheRefPrefix('https://github.com/ACME/WIDGET')).toBe(expected);
  });

  test('preserves case sensitivity for non-GitHub repository URLs', () => {
    const upper = repositoryCacheRefPrefix('https://gitlab.example.com/Org/Repo.git');
    const lower = repositoryCacheRefPrefix('https://gitlab.example.com/org/repo.git');
    expect(upper).toMatch(/^refs\/cairn\/repositories\/[0-9a-f]{64}$/);
    expect(upper).not.toBe(lower);
  });
});
