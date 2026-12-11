import type { MemoryLayer, MemoryRecord } from '@cairn/shared';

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
