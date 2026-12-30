import { mkdir, realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ComputerRefusal } from './refusal.js';

export interface BrowserTransferPathsOptions {
  readonly workspaceDir?: string;
  readonly downloadsDir?: string;
  readonly homeDir?: string;
  readonly tempDir?: string;
}

interface AllowedRoot {
  readonly raw: string;
  readonly real: string;
}

function containsStrict(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

function hasHiddenSegment(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel.split(sep).some((part) => part.startsWith('.'));
}

async function resolveAllowedRoots(options: BrowserTransferPathsOptions): Promise<AllowedRoot[]> {
  const home = options.homeDir ?? homedir();
  const candidates = [
    ...(options.workspaceDir !== undefined && options.workspaceDir.trim() !== ''
      ? [resolve(options.workspaceDir)]
      : []),
    resolve(join(home, 'Downloads')),
    resolve(join(home, 'Desktop')),
    resolve(join(home, 'Documents')),
    resolve(options.tempDir ?? tmpdir()),
  ];
  const roots: AllowedRoot[] = [];
  for (const raw of candidates) {
    try {
      const real = await realpath(raw);
      roots.push({ raw, real });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.warn('[browser-file-transfer] failed to resolve allowed root', {
          raw,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return roots;
}

export async function resolveUploadPaths(
  rawPaths: readonly string[],
  options: BrowserTransferPathsOptions,
  delivery: 'not_delivered' | 'unknown' = 'not_delivered',
): Promise<string[]> {
  if (rawPaths.length === 0) {
    throw new ComputerRefusal('browser_act upload needs at least one file path', delivery);
  }
  const roots = await resolveAllowedRoots(options);
  const resolved: string[] = [];
  for (const entry of rawPaths) {
    const trimmed = entry.trim();
    if (trimmed === '' || trimmed.includes('\0')) {
      throw new ComputerRefusal('browser_act upload path must be a non-empty file path', delivery);
    }
    const candidate = isAbsolute(trimmed)
      ? resolve(trimmed)
      : options.workspaceDir !== undefined && options.workspaceDir.trim() !== ''
        ? resolve(options.workspaceDir, trimmed)
        : null;
    if (candidate === null) {
      throw new ComputerRefusal(
        `browser_act upload refused: ${trimmed} must be an absolute path when no task workspace is set`,
        delivery,
      );
    }
    const matchedRoot = roots.find(
      (root) => containsStrict(root.raw, candidate) || containsStrict(root.real, candidate),
    );
    if (matchedRoot === undefined) {
      throw new ComputerRefusal(
        `browser_act upload refused: ${trimmed} is outside the allowed folders (task workspace, Downloads, Desktop, Documents, temp)`,
        delivery,
      );
    }
    const reqBase = containsStrict(matchedRoot.real, candidate)
      ? matchedRoot.real
      : matchedRoot.raw;
    if (hasHiddenSegment(reqBase, candidate)) {
      throw new ComputerRefusal(
        `browser_act upload refused: ${trimmed} is a hidden file or inside a hidden folder`,
        delivery,
      );
    }
    let realFile: string;
    try {
      realFile = await realpath(candidate);
    } catch {
      throw new ComputerRefusal(
        `browser_act upload refused: ${trimmed} does not exist or cannot be read`,
        delivery,
      );
    }
    if (!containsStrict(matchedRoot.real, realFile)) {
      throw new ComputerRefusal(
        `browser_act upload refused: ${trimmed} resolves outside its allowed folder`,
        delivery,
      );
    }
    if (hasHiddenSegment(matchedRoot.real, realFile)) {
      throw new ComputerRefusal(
        `browser_act upload refused: ${trimmed} resolves to a hidden file or folder`,
        delivery,
      );
    }
    const info = await stat(realFile);
    if (!info.isFile()) {
      throw new ComputerRefusal(
        `browser_act upload refused: ${trimmed} must be a regular file`,
        delivery,
      );
    }
    resolved.push(realFile);
  }
  return resolved;
}

export function validateDownloadFileName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ComputerRefusal('browser_act download needs a fileName');
  }
  const trimmed = raw.trim();
  if (
    trimmed === '' ||
    trimmed.includes('\0') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.startsWith('.')
  ) {
    throw new ComputerRefusal(
      'browser_act download fileName must be a plain non-hidden file name without path separators',
    );
  }
  return trimmed;
}

export async function resolveDownloadTarget(
  fileName: string,
  options: BrowserTransferPathsOptions,
): Promise<string> {
  const safeName = validateDownloadFileName(fileName);
  const root =
    options.downloadsDir ?? options.workspaceDir ?? join(options.homeDir ?? homedir(), 'Downloads');
  await mkdir(root, { recursive: true });
  return join(root, safeName);
}
