import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  type HarnessRuntime,
  nativeInstructionFilesForHarness,
  REPO_INSTRUCTION_FILENAMES,
  type RepoInstructionFilename,
} from '@cairn/shared';
import {
  CANONICAL_GLOBAL_INSTRUCTIONS_PATH,
  harnessLoadsNativeGlobalInstructions,
} from '../harnesses/harness-config-locations.js';

const MAX_REPO_INSTRUCTION_CHARS = 32_768;

export interface RepoInstructionFile {
  readonly path: RepoInstructionFilename;
  readonly content: string;
  readonly bytes: number;
  readonly realPath?: string;
}

export interface RepoInstructionBackfillResult {
  readonly prompt: string | null;
  readonly detectedFiles: readonly RepoInstructionFilename[];
  readonly backfilledFiles: readonly RepoInstructionFilename[];
  readonly skippedNativeFiles: readonly RepoInstructionFilename[];
}

function normalizeInstructionContent(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length <= MAX_REPO_INSTRUCTION_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_REPO_INSTRUCTION_CHARS)}\n\n…(truncated)`;
}

export function inspectRepoInstructionFiles(repoRoot: string): RepoInstructionFile[] {
  const files: RepoInstructionFile[] = [];
  for (const filename of REPO_INSTRUCTION_FILENAMES) {
    const fullPath = join(repoRoot, filename);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    let raw: Buffer;
    try {
      raw = readFileSync(fullPath);
    } catch {
      continue;
    }
    if (raw.includes(0)) continue;
    const content = raw.toString('utf-8');
    if (content.trim() === '') continue;
    let resolved: string | undefined;
    try {
      resolved = realpathSync(fullPath);
    } catch {
      resolved = undefined;
    }
    files.push({
      path: filename,
      content,
      bytes: raw.byteLength,
      ...(resolved !== undefined ? { realPath: resolved } : {}),
    });
  }
  return files;
}

export function selectBackfillRepoInstructionFiles(
  runtime: HarnessRuntime,
  files: readonly RepoInstructionFile[],
): RepoInstructionFile[] {
  const nativeSet = new Set<RepoInstructionFilename>(nativeInstructionFilesForHarness(runtime));
  const coveredRealPaths = new Set<string>();
  const coveredContents = new Set<string>();

  for (const file of files) {
    if (!nativeSet.has(file.path)) continue;
    if (file.realPath !== undefined) coveredRealPaths.add(file.realPath);
    coveredContents.add(file.content.trim());
  }

  const selected: RepoInstructionFile[] = [];
  for (const file of files) {
    if (nativeSet.has(file.path)) continue;
    const trimmed = file.content.trim();
    if (trimmed === '') continue;
    if (file.realPath !== undefined && coveredRealPaths.has(file.realPath)) continue;
    if (coveredContents.has(trimmed)) continue;
    if (file.realPath !== undefined) coveredRealPaths.add(file.realPath);
    coveredContents.add(trimmed);
    selected.push(file);
  }
  return selected;
}

export function formatRepoInstructionBackfillPrompt(
  runtime: HarnessRuntime,
  files: readonly RepoInstructionFile[],
): string | null {
  const selected = selectBackfillRepoInstructionFiles(runtime, files);
  if (selected.length === 0) return null;
  const sections = selected.map(
    (file) => `### ${file.path}\n${normalizeInstructionContent(file.content)}`,
  );
  return `## Repository Instructions (Auto-synced from repo)\n\n${sections.join('\n\n')}`;
}

export function loadRepoInstructionBackfillPrompt(
  runtime: HarnessRuntime,
  repoRoot: string | null | undefined,
): RepoInstructionBackfillResult {
  if (repoRoot === null || repoRoot === undefined || repoRoot.trim() === '') {
    return {
      prompt: null,
      detectedFiles: [],
      backfilledFiles: [],
      skippedNativeFiles: [],
    };
  }
  const files = inspectRepoInstructionFiles(repoRoot);
  const nativeSet = new Set<RepoInstructionFilename>(nativeInstructionFilesForHarness(runtime));
  const selected = selectBackfillRepoInstructionFiles(runtime, files);
  const prompt =
    selected.length === 0
      ? null
      : `## Repository Instructions (Auto-synced from repo)\n\n${selected
          .map((file) => `### ${file.path}\n${normalizeInstructionContent(file.content)}`)
          .join('\n\n')}`;
  return {
    prompt,
    detectedFiles: files.map((file) => file.path),
    backfilledFiles: selected.map((file) => file.path),
    skippedNativeFiles: files.filter((file) => nativeSet.has(file.path)).map((file) => file.path),
  };
}

export const MAX_GLOBAL_INSTRUCTION_CHARS = 16_384;

export interface GlobalInstructionBackfillResult {
  readonly prompt: string | null;
  readonly sourcePath: string | null;
  readonly skippedReason: 'native' | 'empty' | 'duplicate_of_repo' | null;
  readonly contentHash: string | null;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function capInstructionChars(trimmed: string, maxChars: number): string {
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n\n…(truncated)`;
}

export function formatGlobalInstructionBackfillPrompt(
  runtime: HarnessRuntime,
  content: string | null | undefined,
  options?: {
    readonly repoFiles?: readonly RepoInstructionFile[];
    readonly sourceLabel?: string;
  },
): GlobalInstructionBackfillResult {
  if (harnessLoadsNativeGlobalInstructions(runtime)) {
    return { prompt: null, sourcePath: null, skippedReason: 'native', contentHash: null };
  }
  const trimmed = content?.trim() ?? '';
  if (trimmed === '') {
    return { prompt: null, sourcePath: null, skippedReason: 'empty', contentHash: null };
  }
  const sourceLabel = options?.sourceLabel ?? CANONICAL_GLOBAL_INSTRUCTIONS_PATH;
  const contentHash = sha256Text(trimmed);
  if (options?.repoFiles !== undefined && options.repoFiles.length > 0) {
    for (const file of options.repoFiles) {
      const repoTrimmed = file.content.trim();
      if (repoTrimmed !== '' && sha256Text(repoTrimmed) === contentHash) {
        return {
          prompt: null,
          sourcePath: sourceLabel,
          skippedReason: 'duplicate_of_repo',
          contentHash,
        };
      }
    }
  }
  const capped = capInstructionChars(trimmed, MAX_GLOBAL_INSTRUCTION_CHARS);
  return {
    prompt: `## Global Instructions (${sourceLabel})\n\n${capped}`,
    sourcePath: sourceLabel,
    skippedReason: null,
    contentHash,
  };
}

export function loadGlobalInstructionBackfillPrompt(
  runtime: HarnessRuntime,
  options?: {
    readonly homeDir?: string;
    readonly repoRoot?: string | null;
    readonly repoFiles?: readonly RepoInstructionFile[];
  },
): GlobalInstructionBackfillResult {
  if (harnessLoadsNativeGlobalInstructions(runtime)) {
    return { prompt: null, sourcePath: null, skippedReason: 'native', contentHash: null };
  }
  const home = options?.homeDir ?? homedir();
  const fullPath = join(home, '.agents', 'AGENTS.md');
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(fullPath);
  } catch {
    return { prompt: null, sourcePath: null, skippedReason: 'empty', contentHash: null };
  }
  if (!stat.isFile()) {
    return { prompt: null, sourcePath: null, skippedReason: 'empty', contentHash: null };
  }
  let raw: Buffer;
  try {
    raw = readFileSync(fullPath);
  } catch {
    return { prompt: null, sourcePath: null, skippedReason: 'empty', contentHash: null };
  }
  if (raw.includes(0)) {
    return { prompt: null, sourcePath: null, skippedReason: 'empty', contentHash: null };
  }
  const repoFiles =
    options?.repoFiles ??
    (options?.repoRoot !== null && options?.repoRoot !== undefined && options.repoRoot.trim() !== ''
      ? inspectRepoInstructionFiles(options.repoRoot)
      : undefined);
  return formatGlobalInstructionBackfillPrompt(runtime, raw.toString('utf-8'), {
    ...(repoFiles !== undefined ? { repoFiles } : {}),
    sourceLabel: CANONICAL_GLOBAL_INSTRUCTIONS_PATH,
  });
}
