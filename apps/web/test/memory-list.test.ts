import type { MemoryRecord } from '@cairn/shared';
import { expect, test } from 'vitest';
import { ApiError } from '../src/api/client.js';
import {
  isAutoInjected,
  isMemoryTitleUnchanged,
  memoriesByLayer,
  memoryFileNameHint,
  memorySaveErrorMessage,
  normalizeMemoryFileName,
  resolveCorrectionCheckProjectId,
  splitMemoryContent,
  validateMemoryFileName,
} from '../src/coordinator/memory-list.js';
import type { TFunc } from '../src/i18n/translate.js';

const memory = (
  id: string,
  projectId: string | null,
  layer?: MemoryRecord['layer'],
): MemoryRecord => ({
  id,
  agentId: 't1',
  teamId: 't1',
  title: id,
  content: id,
  projectId,
  sourceTodoId: null,
  sourceBuildId: null,
  createdAt: 1,
  updatedAt: 1,
  ...(layer === undefined ? {} : { layer }),
});

test('memories split by scope into injected and lookup lists', () => {
  const memories = [
    memory('a', 'p2'),
    memory('b', null),
    memory('c', 'p2', 'searchable'),
    memory('d', null, 'searchable'),
    memory('e', 'p1'),
  ];
  const ids = (rows: MemoryRecord[]) => rows.map((row) => row.id);
  const team = memoriesByLayer(memories, null);
  expect([ids(team.injected), ids(team.lookup)]).toEqual([['b'], ['d']]);
  const harbor = memoriesByLayer(memories, 'p2');
  expect([ids(harbor.injected), ids(harbor.lookup)]).toEqual([['a'], ['c']]);
  expect(memoriesByLayer([], 'p1')).toEqual({ injected: [], lookup: [] });
});

test('the first line is the summary in plain words and the rest stays Markdown for the detail', () => {
  expect(splitMemoryContent('Run affected tests.\n- unit with --changed\n- e2e for UI')).toEqual({
    summary: 'Run affected tests.',
    details: '- unit with --changed\n- e2e for UI',
  });
  expect(splitMemoryContent('# 发布检查清单\n\n1. rebase，跑 `preflight`。\n2. 盯 CI 到绿。\n')).toEqual({
    summary: '发布检查清单',
    details: '1. rebase，跑 `preflight`。\n2. 盯 CI 到绿。',
  });
  expect(splitMemoryContent('\n  One line only  ')).toEqual({ summary: 'One line only', details: '' });
});

test('only core memories, or rows without a layer, are injected automatically', () => {
  expect(isAutoInjected(undefined)).toBe(true);
  expect(isAutoInjected('core')).toBe(true);
  expect(isAutoInjected('searchable')).toBe(false);
  expect(isAutoInjected('scratchpad')).toBe(false);
});

test('validateMemoryFileName accepts bare names without .md and rejects reserved or unsafe paths', () => {
  for (const valid of [
    'code-style-v2',
    'code-style-v2.md',
    '  release-notes  ',
    'code-style.MD',
    'memory/code-style-v2',
    'memory/code-style-v2.md',
  ]) {
    expect(validateMemoryFileName(valid), valid).toBeNull();
  }
  expect(validateMemoryFileName('')).toBe('empty');
  expect(validateMemoryFileName('   ')).toBe('empty');
  for (const reserved of ['MEMORY.md', 'MEMORY', 'MEMORY.MD', 'memory/MEMORY.md']) {
    expect(validateMemoryFileName(reserved), reserved).toBe('reserved_index');
  }
  for (const invalid of [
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
    'memory/ .md',
    'memory/ ..',
    'memory/ foo',
    'memory/ MEMORY.md',
    '..\\escape',
    '_removed',
    '_removed.md',
    'journal/2026-01.md',
    'other/notes.md',
  ]) {
    expect(validateMemoryFileName(invalid), invalid).toBe('invalid_path');
  }
});

test('memorySaveErrorMessage maps 400 and 409 API errors to actionable Chinese copy', () => {
  const t = ((key: string) => key) as TFunc;
  expect(
    memorySaveErrorMessage(new ApiError(409, 'memory file memory/other.md already exists'), t),
  ).toBe('已有同名记忆文件，请使用其他文件名。');
  expect(
    memorySaveErrorMessage(new ApiError(400, 'MEMORY.md is reserved for the index'), t),
  ).toBe('MEMORY.md 为索引保留名称，请使用其他文件名。');
  expect(
    memorySaveErrorMessage(new ApiError(400, 'memory file name cannot be changed here'), t),
  ).toBe('索引文件名不能修改。');
  expect(
    memorySaveErrorMessage(new ApiError(400, 'invalid memory path memory/../escape'), t),
  ).toBe('文件名格式有误，不能包含路径或以点开头。');
  expect(memorySaveErrorMessage(new ApiError(500, 'internal server error'), t)).toBe(
    '没有保存成功，原内容保持不变，请重试。',
  );
  expect(memorySaveErrorMessage(new Error('network'), t)).toBe(
    '没有保存成功，原内容保持不变，请重试。',
  );
});

test('resolveCorrectionCheckProjectId never targets archived projects', () => {
  const active = { id: 'p-active', archivedAt: null };
  const archived = { id: 'p-archived', archivedAt: 1_758_000_000_000 };

  expect(resolveCorrectionCheckProjectId(active, null, [archived, active])).toBe('p-active');
  expect(resolveCorrectionCheckProjectId(archived, 'p-active', [archived, active])).toBeNull();
  expect(resolveCorrectionCheckProjectId(null, 'p-archived', [archived, active])).toBe('p-active');
  expect(resolveCorrectionCheckProjectId(null, 'p-active', [archived, active])).toBe('p-active');
  expect(resolveCorrectionCheckProjectId(null, null, [archived, active])).toBe('p-active');
  expect(resolveCorrectionCheckProjectId(null, 'p-archived', [archived])).toBeNull();
  expect(resolveCorrectionCheckProjectId(null, null, [archived])).toBeNull();
});

test('normalizeMemoryFileName appends .md, normalizes case/prefix, and rejects invalid names', () => {
  expect(normalizeMemoryFileName('code-style-v2')).toBe('code-style-v2.md');
  expect(normalizeMemoryFileName('  release-notes  ')).toBe('release-notes.md');
  expect(normalizeMemoryFileName('code-style.MD')).toBe('code-style.md');
  expect(normalizeMemoryFileName('memory/code-style-v2')).toBe('code-style-v2.md');
  expect(normalizeMemoryFileName('memory/code-style-v2.md')).toBe('code-style-v2.md');
  for (const rejected of ['', '   ', '../escape', 'MEMORY.md', 'MEMORY', 'memory/ .md', 'memory/ ..']) {
    expect(normalizeMemoryFileName(rejected), rejected).toBeNull();
  }
});

test('isMemoryTitleUnchanged treats equivalent .md-omitted names as unchanged without breaking fixture titles', () => {
  expect(isMemoryTitleUnchanged('code-style.md', 'code-style.md')).toBe(true);
  expect(isMemoryTitleUnchanged('code-style', 'code-style.md')).toBe(true);
  expect(isMemoryTitleUnchanged('code-style.MD', 'code-style.md')).toBe(true);
  expect(isMemoryTitleUnchanged('  memory/code-style  ', 'code-style.md')).toBe(true);
  expect(isMemoryTitleUnchanged('code-style-v2', 'code-style.md')).toBe(false);
  expect(isMemoryTitleUnchanged('代码风格', '代码风格')).toBe(true);
  expect(isMemoryTitleUnchanged('代码风格.md', '代码风格')).toBe(false);
});

test('memoryFileNameHint previews auto .md suffix and explains empty vs valid inputs', () => {
  const t = ((key: string, params?: Record<string, string | number>) =>
    params ? key.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? '')) : key) as TFunc;
  expect(memoryFileNameHint('code-style-v2', t)).toBe('保存时自动补全为 code-style-v2.md');
  expect(memoryFileNameHint('code-style.MD', t)).toBe('保存时自动补全为 code-style.md');
  expect(memoryFileNameHint('memory/notes', t)).toBe('保存时自动补全为 notes.md');
  expect(memoryFileNameHint('code-style.md', t)).toBe('可省略 .md 后缀，保存时自动补全');
  expect(memoryFileNameHint('', t)).toBe('请输入文件名。');
  expect(memoryFileNameHint('   ', t)).toBe('请输入文件名。');
  expect(memoryFileNameHint('../escape', t)).toBeNull();
  expect(memoryFileNameHint('MEMORY.md', t)).toBeNull();
});
