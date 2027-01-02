import { describe, expect, it } from 'vitest';
import {
  basenameOf,
  collectToolFilePaths,
  normalizeFilePath,
} from '../src/runtime/coordinator/thread-search-files.js';

describe('coordinator/thread-search-files', () => {
  it('normalizes relative file paths and rejects unsafe, absolute, URL, oversized, or bare inputs', () => {
    expect(normalizeFilePath('  ././src\\app\\main.ts  ')).toBe('src/app/main.ts');
    expect(normalizeFilePath('README.md')).toBe('README.md');
    expect(normalizeFilePath('')).toBeNull();
    expect(normalizeFilePath('a'.repeat(301))).toBeNull();
    expect(normalizeFilePath('https://example.com/a.ts')).toBeNull();
    expect(normalizeFilePath('/etc/passwd')).toBeNull();
    expect(normalizeFilePath('src/../secret.env')).toBeNull();
    expect(normalizeFilePath('src/has space.ts')).toBeNull();
    expect(normalizeFilePath('bareword')).toBeNull();
  });

  it('extracts basenames and recursively collects tool file paths up to depth 4', () => {
    expect(basenameOf('src/a/b.ts')).toBe('b.ts');
    expect(basenameOf('file.ts')).toBe('file.ts');

    const out = new Set<string>();
    collectToolFilePaths(
      {
        path: './src/a.ts',
        files: ['src/b.ts', '/abs/skip.ts'],
        nested: [{ file_path: 'src/c.ts' }],
        deep: { l1: { l2: { l3: { l4: { path: 'too/deep.ts' } } } } },
      },
      out,
    );
    expect([...out].sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });
});
