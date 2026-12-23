import type { MemoryLayer, MemoryRecord } from '@cairn/shared';
import { WORKSPACE_MARKERS } from '@cairn/shared';
import { ApiError } from '../api/client.js';
import type { TFunc } from '../i18n/translate.js';

export type MemoryFileNameIssue = 'empty' | 'reserved_index' | 'invalid_path';

function parseMemoryFileName(
  raw: string,
): { ok: true; normalized: string } | { ok: false; issue: MemoryFileNameIssue } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, issue: 'empty' };
  if (trimmed.includes('\0') || trimmed.includes('\\')) {
    return { ok: false, issue: 'invalid_path' };
  }
  const name = trimmed.startsWith('memory/') ? trimmed.slice('memory/'.length) : trimmed;
  if (
    name === '' ||
    name !== name.trim() ||
    name === '.' ||
    name === '..' ||
    name.startsWith('.') ||
    name.includes('/')
  ) {
    return { ok: false, issue: 'invalid_path' };
  }
  const normalized = /\.md$/i.test(name) ? `${name.slice(0, -3)}.md` : `${name}.md`;
  if (normalized === WORKSPACE_MARKERS.memoryIndex) return { ok: false, issue: 'reserved_index' };
  if (normalized === '_removed.md') return { ok: false, issue: 'invalid_path' };
  return { ok: true, normalized };
}

export function validateMemoryFileName(raw: string): MemoryFileNameIssue | null {
  const parsed = parseMemoryFileName(raw);
  return parsed.ok ? null : parsed.issue;
}

export function normalizeMemoryFileName(raw: string): string | null {
  const parsed = parseMemoryFileName(raw);
  return parsed.ok ? parsed.normalized : null;
}

export function isMemoryTitleUnchanged(draft: string, original: string): boolean {
  if (draft === original) return true;
  const normalized = normalizeMemoryFileName(draft);
  return normalized !== null && normalized === original;
}

export function memoryFileNameHint(raw: string, t: TFunc): string | null {
  const parsed = parseMemoryFileName(raw);
  if (!parsed.ok) {
    return parsed.issue === 'empty' ? t('请输入文件名。') : null;
  }
  if (raw.trim() !== parsed.normalized) {
    return t('保存时自动补全为 {name}', { name: parsed.normalized });
  }
  return t('可省略 .md 后缀，保存时自动补全');
}

export function memoryFileNameIssueMessage(
  issue: Exclude<MemoryFileNameIssue, 'empty'>,
  t: TFunc,
): string {
  if (issue === 'reserved_index') {
    return t('MEMORY.md 为索引保留名称，请使用其他文件名。');
  }
  return t('文件名格式有误，不能包含路径或以点开头。');
}

export function memorySaveErrorMessage(error: unknown, t: TFunc): string {
  if (error instanceof ApiError) {
    if (error.status === 409 && /already exists/i.test(error.message)) {
      return t('已有同名记忆文件，请使用其他文件名。');
    }
    if (error.status === 400 && /MEMORY\.md is reserved/i.test(error.message)) {
      return t('MEMORY.md 为索引保留名称，请使用其他文件名。');
    }
    if (error.status === 400 && /cannot be changed/i.test(error.message)) {
      return t('索引文件名不能修改。');
    }
    if (error.status === 400 && /memory path/i.test(error.message)) {
      return t('文件名格式有误，不能包含路径或以点开头。');
    }
  }
  return t('没有保存成功，原内容保持不变，请重试。');
}

export function isAutoInjected(layer: MemoryLayer | undefined): boolean {
  return layer === undefined || layer === 'core';
}

export function memoriesByLayer(
  memories: MemoryRecord[],
  projectId: string | null,
): { injected: MemoryRecord[]; lookup: MemoryRecord[] } {
  const inScope = memories.filter((memory) => memory.projectId === projectId);
  return {
    injected: inScope.filter((memory) => isAutoInjected(memory.layer)),
    lookup: inScope.filter((memory) => !isAutoInjected(memory.layer)),
  };
}

export function resolveCorrectionCheckProjectId(
  currentProject: { id: string; archivedAt?: number | null } | null,
  correctionProjectId: string | null,
  projects: ReadonlyArray<{ id: string; archivedAt?: number | null }>,
): string | null {
  if (currentProject !== null) {
    return currentProject.archivedAt == null ? currentProject.id : null;
  }
  const active = projects.filter((project) => project.archivedAt == null);
  if (
    correctionProjectId !== null &&
    active.some((project) => project.id === correctionProjectId)
  ) {
    return correctionProjectId;
  }
  return active[0]?.id ?? null;
}

// A memory file is Markdown: its first line, without the heading or list marker, is the
// summary; the rest stays Markdown for the detail view to render.
export function splitMemoryContent(content: string): { summary: string; details: string } {
  const lines = content.split('\n');
  const first = lines.findIndex((line) => line.trim() !== '');
  if (first === -1) return { summary: '', details: '' };
  const summary = (lines[first] ?? '').trim().replace(/^(#{1,6}|[-*+]|\d+[.)])\s+/, '');
  return {
    summary,
    details: lines
      .slice(first + 1)
      .join('\n')
      .trim(),
  };
}
