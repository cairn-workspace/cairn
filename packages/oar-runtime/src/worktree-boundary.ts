import { existsSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { OarStreamRecordPart } from './stream-mapper.js';

export interface OarWorktreeBoundary {
  readonly worktreeCwd: string;
  readonly forbiddenRoots?: readonly string[];
}

export interface OarWorktreeBoundaryViolation {
  readonly tool: string;
  readonly path: string;
  readonly worktreeCwd: string;
}

const ABS_PATH_RE = /\/(?:home|Users|root|opt|srv|tmp|var)[^\s"'`;&|)<>]*/g;

function normalizePath(target: string): string {
  const resolved = resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isInside(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}/`);
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
  return out;
}

function findGitCheckoutRoot(candidate: string): string | null {
  let current = candidate;
  for (let depth = 0; depth < 32; depth += 1) {
    if (existsSync(`${current}/.git`)) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export function detectOutOfWorktreeAccess(
  part: OarStreamRecordPart,
  boundary: OarWorktreeBoundary,
): OarWorktreeBoundaryViolation | null {
  if (part.kind !== 'tool') return null;
  const payload = part.payload as Record<string, unknown>;
  const stage = payload.stage;
  if (stage !== 'started' && stage !== 'input') return null;

  const tool =
    typeof payload.tool === 'string' && payload.tool.trim() !== ''
      ? payload.tool
      : typeof payload.toolName === 'string' && payload.toolName.trim() !== ''
        ? payload.toolName
        : 'tool';

  let parsedInput: unknown = payload.input;
  if (typeof parsedInput === 'string') {
    try {
      parsedInput = JSON.parse(parsedInput);
    } catch {
      // Keep raw string
    }
  }
  const texts = collectStrings(parsedInput);
  if (typeof payload.command === 'string') texts.push(payload.command);
  if (typeof payload.path === 'string') texts.push(payload.path);
  if (texts.length === 0) return null;

  const ownRoot = normalizePath(boundary.worktreeCwd);
  const forbiddenRoots = (boundary.forbiddenRoots ?? []).map(normalizePath);

  for (const text of texts) {
    for (const match of text.matchAll(ABS_PATH_RE)) {
      const rawPath = match[0].replace(/[.,:]+$/, '');
      if (rawPath === '') continue;
      const normalized = normalizePath(rawPath);
      if (isInside(normalized, ownRoot)) continue;

      if (forbiddenRoots.some((root) => isInside(normalized, root))) {
        return { tool, path: rawPath, worktreeCwd: boundary.worktreeCwd };
      }

      const gitRoot = findGitCheckoutRoot(normalized);
      if (gitRoot !== null && !isInside(gitRoot, ownRoot)) {
        return { tool, path: rawPath, worktreeCwd: boundary.worktreeCwd };
      }
    }
  }
  return null;
}

export function formatWorktreeBoundarySteer(violation: OarWorktreeBoundaryViolation): string {
  return [
    `[Workspace boundary violation] Your tool call (${violation.tool}) accessed ${violation.path}, which is outside your assigned worktree ${violation.worktreeCwd}.`,
    `Stop accessing external checkouts immediately and make all file reads, edits, tests, and git commits strictly inside ${violation.worktreeCwd}.`,
  ].join(' ');
}
