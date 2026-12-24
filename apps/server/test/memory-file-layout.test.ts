import { describe, expect, test } from 'vitest';
import { HttpError } from '../src/lib/errors.js';
import {
  canonicalMemoryDocumentPath,
  canonicalMemoryTopicRenamePath,
} from '../src/services/memory/memory-file-layout.js';

describe('canonicalMemoryDocumentPath', () => {
  test('normalizes bare topic names, memory/ prefixes, and MEMORY.md', () => {
    expect(canonicalMemoryDocumentPath('MEMORY.md')).toBe('MEMORY.md');
    expect(canonicalMemoryDocumentPath('  MEMORY.md  ')).toBe('MEMORY.md');
    expect(canonicalMemoryDocumentPath('notes')).toBe('memory/notes.md');
    expect(canonicalMemoryDocumentPath('  notes  ')).toBe('memory/notes.md');
    expect(canonicalMemoryDocumentPath('notes.md')).toBe('memory/notes.md');
    expect(canonicalMemoryDocumentPath('notes.MD')).toBe('memory/notes.md');
    expect(canonicalMemoryDocumentPath('memory/notes')).toBe('memory/notes.md');
    expect(canonicalMemoryDocumentPath('memory/notes.md')).toBe('memory/notes.md');
    expect(canonicalMemoryDocumentPath('journal/2026-01.md')).toBe('journal/2026-01.md');
  });

  test('rejects empty, dot, traversal, and non-canonical paths', () => {
    for (const input of [
      '',
      '   ',
      '.',
      '..',
      '.hidden',
      '.md',
      '../escape',
      '../escape.md',
      'memory/',
      'memory/.',
      'memory/..',
      'memory/.hidden',
      'memory/../escape',
      'memory/a/b',
      '..\\escape',
      'other/notes.md',
    ]) {
      expect(() => canonicalMemoryDocumentPath(input), `input=${JSON.stringify(input)}`).toThrow(
        HttpError,
      );
    }
  });
});

describe('canonicalMemoryTopicRenamePath', () => {
  test('normalizes topic rename titles to memory/<name>.md', () => {
    expect(canonicalMemoryTopicRenamePath('release-notes')).toBe('memory/release-notes.md');
    expect(canonicalMemoryTopicRenamePath('  release-notes.md  ')).toBe('memory/release-notes.md');
    expect(canonicalMemoryTopicRenamePath('memory/release-notes')).toBe('memory/release-notes.md');
  });

  test('rejects reserved index/trash names, journals, and traversal paths', () => {
    for (const input of [
      'MEMORY.md',
      'MEMORY',
      'memory/MEMORY.md',
      '_removed.md',
      '_removed',
      'journal/2026-01.md',
      '..',
      '../escape',
      'memory/../escape',
    ]) {
      expect(() => canonicalMemoryTopicRenamePath(input), `input=${JSON.stringify(input)}`).toThrow(
        HttpError,
      );
    }
  });
});
