import { WORKSPACE_MARKERS } from '@cairn/shared';
import { and, eq, isNotNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { project } from '../db/schema.js';
import {
  BULLET_PREFIX_RE,
  isStaleMemoryLine,
  splitMemoryLines,
  TRAILING_PUNCT_RE,
} from './memory-file-layout.js';
import {
  type MemoryFileDeps,
  readMemoryDocument,
  writeMemoryDocumentAtomic,
} from './memory-files.js';

const DATE_PREFIX_RE =
  /^(?:(?:\*\*|\[|\(|【|（)?\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:\*\*|\]|\)|】|）)?)(?:\s*[:：—–\-|]?\s*)/;

const MARKDOWN_EMPHASIS_RE = /\*\*|__/g;

function isStructuralLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('<!--')) return true;
  return isStaleMemoryLine(line);
}

export function normalizeRuleLine(line: string): string {
  if (isStructuralLine(line)) return '';
  const withoutBullet = line.replace(BULLET_PREFIX_RE, '').trim();
  const withoutDate = withoutBullet.replace(DATE_PREFIX_RE, '').trim();
  const candidate = withoutDate.length > 0 ? withoutDate : withoutBullet;
  return candidate
    .replace(MARKDOWN_EMPHASIS_RE, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(TRAILING_PUNCT_RE, '');
}

export function extractRuleSet(text: string): Set<string> {
  const rules = new Set<string>();
  for (const line of splitMemoryLines(text)) {
    const normalized = normalizeRuleLine(line);
    if (normalized.length > 0) rules.add(normalized);
  }
  return rules;
}

function collapseBlankLines(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const isBlank = line.trim() === '';
    if (isBlank && (out.length === 0 || out[out.length - 1]?.trim() === '')) continue;
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1]?.trim() === '') out.pop();
  return out;
}

export function dedupeInstructionLines(instructions: string): string {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const line of splitMemoryLines(instructions)) {
    const normalized = normalizeRuleLine(line);
    if (normalized.length > 0) {
      if (seen.has(normalized)) continue;
      seen.add(normalized);
    }
    kept.push(line);
  }
  return collapseBlankLines(kept).join('\n');
}

export function filterMemoryTextAgainstInstructions(
  incomingText: string,
  instructions: string,
): { filteredText: string; skippedLines: string[] } {
  const instructionRules = extractRuleSet(instructions);
  if (instructionRules.size === 0) {
    return { filteredText: incomingText, skippedLines: [] };
  }
  const kept: string[] = [];
  const skippedLines: string[] = [];
  for (const line of splitMemoryLines(incomingText)) {
    const normalized = normalizeRuleLine(line);
    if (normalized.length > 0 && instructionRules.has(normalized)) {
      skippedLines.push(line);
      continue;
    }
    kept.push(line);
  }
  if (skippedLines.length === 0) {
    return { filteredText: incomingText, skippedLines: [] };
  }
  const collapsed = collapseBlankLines(kept);
  const hasSubstantive = collapsed.some((line) => line.trim() !== '');
  return {
    filteredText: hasSubstantive ? collapsed.join('\n') : '',
    skippedLines,
  };
}

export function stripDuplicateMemoryLines(
  memoryContent: string,
  instructions: string,
): { content: string; removedLines: string[] } {
  const instructionRules = extractRuleSet(instructions);
  if (instructionRules.size === 0 || memoryContent.trim() === '') {
    return { content: memoryContent, removedLines: [] };
  }
  const kept: string[] = [];
  const removedLines: string[] = [];
  for (const line of splitMemoryLines(memoryContent)) {
    const normalized = normalizeRuleLine(line);
    if (normalized.length > 0 && instructionRules.has(normalized)) {
      removedLines.push(line);
      continue;
    }
    kept.push(line);
  }
  if (removedLines.length === 0) {
    return { content: memoryContent, removedLines: [] };
  }
  const collapsed = collapseBlankLines(kept);
  return {
    content: collapsed.length === 0 ? '' : `${collapsed.join('\n')}\n`,
    removedLines,
  };
}

export function readProjectInstructions(db: Db, teamId: string, projectId: string): string | null {
  const row = db
    .select({ instructions: project.instructions })
    .from(project)
    .where(and(eq(project.id, projectId), eq(project.teamId, teamId)))
    .get();
  if (row === undefined || row.instructions === null || row.instructions.trim() === '') {
    return null;
  }
  return row.instructions;
}

export function dedupeProjectMemoryAgainstInstructions(
  deps: MemoryFileDeps,
  scope: { teamId: string; projectId: string },
  instructions: string | null,
): { removedLines: string[]; updated: boolean } {
  if (instructions === null || instructions.trim() === '') {
    return { removedLines: [], updated: false };
  }
  const current = readMemoryDocument(deps.dataDir, scope, WORKSPACE_MARKERS.memoryIndex);
  if (current === null || current.content.trim() === '') {
    return { removedLines: [], updated: false };
  }
  const stripped = stripDuplicateMemoryLines(current.content, instructions);
  if (stripped.removedLines.length === 0) {
    return { removedLines: [], updated: false };
  }
  writeMemoryDocumentAtomic(deps, {
    scope,
    relPath: WORKSPACE_MARKERS.memoryIndex,
    content: stripped.content,
    expectedBaseVersion: current.sha256,
    actor: 'migration',
  });
  return { removedLines: stripped.removedLines, updated: true };
}

export function dedupeAllProjectMemoriesAgainstInstructions(
  deps: MemoryFileDeps,
  teamId?: string,
): { projectsUpdated: number; removedLines: number } {
  const rows =
    teamId !== undefined
      ? deps.db
          .select({ id: project.id, teamId: project.teamId, instructions: project.instructions })
          .from(project)
          .where(and(eq(project.teamId, teamId), isNotNull(project.instructions)))
          .all()
      : deps.db
          .select({ id: project.id, teamId: project.teamId, instructions: project.instructions })
          .from(project)
          .where(isNotNull(project.instructions))
          .all();

  let projectsUpdated = 0;
  let removedLines = 0;
  for (const row of rows) {
    const res = dedupeProjectMemoryAgainstInstructions(
      deps,
      { teamId: row.teamId, projectId: row.id },
      row.instructions,
    );
    if (res.updated) {
      projectsUpdated += 1;
      removedLines += res.removedLines.length;
    }
  }
  return { projectsUpdated, removedLines };
}
