#!/usr/bin/env node
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ORPHAN_INVENTORY_SCHEMA = 'orphan-dir-inventory/1';
export const ALLOWED_CACHE_CTL_DIRS = new Set(['npm', 'pnpm', 'pip', 'go-build']);
export const ALLOWED_HOME_CAIRN_DIRS = new Set(['cairn-board', 'cairn-handoff', 'cairn-eval']);
export const CACHE_CTL_TEMP_PATTERN =
  /^(?:cairn-|admit\d*-|repro-|tmp-|temp-|build-|test-|runner-|worktree-)/i;

const ACTIVE_BOARD_KEYWORDS = ['进行中', '卡住', '他人负责', '等待'];
const DEDICATED_ACTIVE_CELL_RE =
  /^(?:(?:🟡|🟠|🔴|🔵|⏳|🚧|⏸️|👀)\s*)?(?:进行中|卡住|他人负责|等待)(?:[\s:：(/（—-].*)?$/u;
const DEDICATED_TERMINAL_CELL_RE =
  /^(?:(?:✅|☑️|✔️|🟢|⚪|❌|🗑️)\s*)?(?:已完成|已合并|已关闭|已取消|已废弃|done|closed|merged|cancelled|abandoned)(?:\s*\([^)]*\))?$/iu;
const TABLE_DELIMITER_ROW_RE = /^\|\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/;
const TABLE_DELIMITER_CELL_RE = /^:?-{2,}:?$/;
const HEADER_ID_LABELS = new Set(['id', 'slice', 'slice id', 'task', '任务', '编号']);
const KERNEL_PSEUDO_FD_RE = /^[a-z0-9_]+:\[/i;

function stripInlineFormatting(rawCell) {
  return rawCell
    .trim()
    .replace(/^\*\*|\*\*$/g, '')
    .replace(/^`+|`+$/g, '')
    .trim();
}

function splitMarkdownRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return null;
  const rawParts = trimmed.split('|');
  const end = trimmed.endsWith('|') ? rawParts.length - 1 : rawParts.length;
  const cells = rawParts.slice(1, end).map((cell) => cell.trim());
  return cells.length >= 2 ? cells : null;
}

export function parseActiveBoardIds(markdownText) {
  const activeIds = new Set();
  if (typeof markdownText !== 'string' || markdownText.length === 0) return activeIds;
  const lines = markdownText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.length === 0 || TABLE_DELIMITER_ROW_RE.test(line)) continue;
    const nextLine = i + 1 < lines.length ? lines[i + 1].trim() : '';
    if (TABLE_DELIMITER_ROW_RE.test(nextLine)) continue;
    const cells = splitMarkdownRow(line);
    if (!cells) continue;
    const id = stripInlineFormatting(cells[0]);
    if (
      id.length === 0 ||
      TABLE_DELIMITER_CELL_RE.test(id) ||
      HEADER_ID_LABELS.has(id.toLowerCase())
    ) {
      continue;
    }
    const restCells = cells.slice(1).map((cell) => stripInlineFormatting(cell));
    const hasDedicatedActive = restCells.some((cell) => DEDICATED_ACTIVE_CELL_RE.test(cell));
    const hasDedicatedTerminal = restCells.some((cell) => DEDICATED_TERMINAL_CELL_RE.test(cell));
    const hasAnyActiveKeyword = restCells.some((cell) =>
      ACTIVE_BOARD_KEYWORDS.some((keyword) => cell.includes(keyword)),
    );
    if (hasDedicatedActive || (!hasDedicatedTerminal && hasAnyActiveKeyword)) {
      activeIds.add(id);
    }
  }
  return activeIds;
}

function normalizeProcLinkTarget(linkPath, rawTarget) {
  if (
    rawTarget.length === 0 ||
    rawTarget.endsWith(' (deleted)') ||
    rawTarget.startsWith('anon_inode:') ||
    KERNEL_PSEUDO_FD_RE.test(rawTarget)
  ) {
    return null;
  }
  return isAbsolute(rawTarget) ? normalize(rawTarget) : resolve(dirname(linkPath), rawTarget);
}

export function collectLiveOwnedPaths(procRoot = '/proc') {
  const results = [];
  let procEntries;
  try {
    procEntries = readdirSync(procRoot, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of procEntries) {
    if (!/^\d+$/.test(entry.name)) continue;
    const pid = Number.parseInt(entry.name, 10);
    if (!Number.isFinite(pid)) continue;
    const seenForPid = new Set();
    const pidDir = join(procRoot, entry.name);
    const cwdLink = join(pidDir, 'cwd');
    try {
      const target = normalizeProcLinkTarget(cwdLink, readlinkSync(cwdLink));
      if (target !== null) {
        seenForPid.add(target);
        results.push({ pid, path: target });
      }
    } catch {
      // Ignore EACCES / ENOENT / ESRCH.
    }
    const fdDir = join(pidDir, 'fd');
    let fdEntries;
    try {
      fdEntries = readdirSync(fdDir);
    } catch {
      continue;
    }
    for (const fdName of fdEntries) {
      const fdLink = join(fdDir, fdName);
      try {
        const target = normalizeProcLinkTarget(fdLink, readlinkSync(fdLink));
        if (target !== null && !seenForPid.has(target)) {
          seenForPid.add(target);
          results.push({ pid, path: target });
        }
      } catch {
        // Ignore transient fd closure.
      }
    }
  }
  return results;
}

function canonicalPathVariants(inputPath) {
  const lexical = resolve(inputPath);
  const variants = new Set([lexical]);
  try {
    variants.add(realpathSync(lexical));
  } catch {
    const parent = dirname(lexical);
    if (parent !== lexical) {
      try {
        variants.add(join(realpathSync(parent), basename(lexical)));
      } catch {
        // Keep lexical path.
      }
    }
  }
  return [...variants];
}

function buildNormalizedLivePathList(liveOwnedPaths) {
  const uniqueRawPaths = new Set();
  for (const item of liveOwnedPaths) {
    if (item && typeof item.path === 'string' && item.path.length > 0) {
      uniqueRawPaths.add(item.path);
    }
  }
  const normalized = new Set();
  for (const rawPath of uniqueRawPaths) {
    for (const variant of canonicalPathVariants(rawPath)) normalized.add(variant);
  }
  return [...normalized];
}

function isPathInsideOrEqual(candidateChild, candidateDir) {
  if (candidateChild === candidateDir) return true;
  const prefix = candidateDir.endsWith(sep) ? candidateDir : `${candidateDir}${sep}`;
  return candidateChild.startsWith(prefix);
}

function hasLiveProcessOwner(dirPath, normalizedLivePaths) {
  if (normalizedLivePaths.length === 0) return false;
  const dirVariants = canonicalPathVariants(dirPath);
  for (const livePath of normalizedLivePaths) {
    for (const dirVariant of dirVariants) {
      if (isPathInsideOrEqual(livePath, dirVariant)) return true;
    }
  }
  return false;
}

function computeDirectoryBytes(rootDir) {
  let total = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    let entries;
    try {
      entries = readdirSync(current);
    } catch {
      continue;
    }
    for (const name of entries) {
      const childPath = join(current, name);
      let st;
      try {
        st = lstatSync(childPath);
      } catch {
        continue;
      }
      if (st.isDirectory()) stack.push(childPath);
      else total += st.size;
    }
  }
  return total;
}

function listSortedChildDirectories(parentDir) {
  if (!existsSync(parentDir)) return [];
  let names;
  try {
    names = readdirSync(parentDir);
  } catch {
    return [];
  }
  names.sort((a, b) => a.localeCompare(b));
  const dirs = [];
  for (const name of names) {
    const fullPath = join(parentDir, name);
    let st;
    try {
      st = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    dirs.push({ name, path: fullPath, mtimeMs: st.mtimeMs });
  }
  return dirs;
}

export function scanOrphanDirectories(opts = {}) {
  const homeDir = resolve(opts.homeDir ?? homedir());
  const repoRoot = resolve(opts.repoRoot ?? process.cwd());
  const boardPath = resolve(opts.boardPath ?? join(homeDir, 'cairn-board', 'BACKEND-LEAD.md'));
  const minAgeMs = opts.minAgeMs ?? 15 * 60_000;
  const now = opts.now ?? Date.now();
  const computeBytes = opts.computeBytes ?? true;
  const liveOwnedPaths = opts.liveOwnedPaths ?? collectLiveOwnedPaths();
  const normalizedLivePaths = buildNormalizedLivePathList(liveOwnedPaths);
  const orphans = [];

  const cacheCtlRoot = join(homeDir, '.cache', 'ctl');
  for (const entry of listSortedChildDirectories(cacheCtlRoot)) {
    if (ALLOWED_CACHE_CTL_DIRS.has(entry.name)) continue;
    if (hasLiveProcessOwner(entry.path, normalizedLivePaths)) continue;
    const ageMs = Math.max(0, now - entry.mtimeMs);
    const matchesTempPattern = CACHE_CTL_TEMP_PATTERN.test(entry.name);
    const exceedsMinAge = ageMs >= minAgeMs;
    if (!matchesTempPattern && !exceedsMinAge) continue;
    const bytes = computeBytes ? computeDirectoryBytes(entry.path) : 0;
    const reason = matchesTempPattern
      ? `unowned temp/build directory in .cache/ctl matching "${entry.name}" with no live process owner`
      : `unowned .cache/ctl directory older than ${Math.round(minAgeMs / 60_000)}m (age ${Math.floor(ageMs / 60_000)}m) with no live process owner`;
    orphans.push({
      category: 'cache-ctl',
      path: entry.path,
      name: entry.name,
      bytes,
      mtimeMs: entry.mtimeMs,
      reason,
    });
  }

  const worktreesRoot = join(repoRoot, '.claude', 'worktrees');
  const boardExists = existsSync(boardPath);
  let activeBoardIds = new Set();
  if (boardExists) {
    try {
      activeBoardIds = parseActiveBoardIds(readFileSync(boardPath, 'utf8'));
    } catch {
      activeBoardIds = new Set();
    }
  }
  for (const entry of listSortedChildDirectories(worktreesRoot)) {
    if (activeBoardIds.has(entry.name)) continue;
    if (hasLiveProcessOwner(entry.path, normalizedLivePaths)) continue;
    const bytes = computeBytes ? computeDirectoryBytes(entry.path) : 0;
    const reason = boardExists
      ? `worktree "${entry.name}" is not an active row in ${basename(boardPath)} and has no live process owner`
      : `worktree "${entry.name}" has no live process owner and board file is missing (${boardPath})`;
    orphans.push({
      category: 'worktree',
      path: entry.path,
      name: entry.name,
      bytes,
      mtimeMs: entry.mtimeMs,
      reason,
    });
  }

  for (const entry of listSortedChildDirectories(homeDir)) {
    if (!entry.name.startsWith('cairn-') || entry.name.length <= 'cairn-'.length) continue;
    if (ALLOWED_HOME_CAIRN_DIRS.has(entry.name)) continue;
    if (hasLiveProcessOwner(entry.path, normalizedLivePaths)) continue;
    const bytes = computeBytes ? computeDirectoryBytes(entry.path) : 0;
    orphans.push({
      category: 'home-scratch',
      path: entry.path,
      name: entry.name,
      bytes,
      mtimeMs: entry.mtimeMs,
      reason: `top-level home directory "${entry.name}" is not in infrastructure allowlist and has no live process owner`,
    });
  }

  let totalOrphanBytes = 0;
  for (const orphan of orphans) totalOrphanBytes += orphan.bytes;

  return {
    schema: ORPHAN_INVENTORY_SCHEMA,
    scannedAt: new Date(now).toISOString(),
    totalOrphanBytes,
    orphans,
  };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

export function parseCliArgs(argv) {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const parsed = {
    json: false,
    failOnOrphan: false,
    homeDir: homedir(),
    repoRoot: resolve(scriptDir, '../..'),
    boardPath: undefined,
    minAgeMs: 15 * 60_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      parsed.json = true;
      continue;
    }
    if (arg === '--fail-on-orphan') {
      parsed.failOnOrphan = true;
      continue;
    }
    const eqIndex = arg.indexOf('=');
    const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    const inlineValue = eqIndex >= 0 ? arg.slice(eqIndex + 1) : undefined;
    if (flag === '--home' || flag === '--repo' || flag === '--board' || flag === '--min-age-min') {
      const value = inlineValue ?? argv[i + 1];
      if (value === undefined || value.length === 0) throw new Error(`Missing value for ${flag}`);
      if (inlineValue === undefined) i += 1;
      if (flag === '--home') parsed.homeDir = resolve(value);
      else if (flag === '--repo') parsed.repoRoot = resolve(value);
      else if (flag === '--board') parsed.boardPath = resolve(value);
      else if (flag === '--min-age-min') {
        const minutes = Number.parseFloat(value);
        if (!Number.isFinite(minutes) || minutes < 0) {
          throw new Error(`Invalid --min-age-min value: ${value}`);
        }
        parsed.minAgeMs = Math.round(minutes * 60_000);
      }
      continue;
    }
    throw new Error(`Unknown CLI argument: ${arg}`);
  }
  return {
    ...parsed,
    boardPath: parsed.boardPath ?? join(parsed.homeDir, 'cairn-board', 'BACKEND-LEAD.md'),
  };
}

function formatHumanSummary(report) {
  const lines = [`Orphan directory inventory (${report.scannedAt})`];
  if (report.orphans.length === 0) {
    lines.push('No orphan directories found (0 B).');
    return lines.join('\n');
  }
  lines.push(
    `Found ${report.orphans.length} orphan ${report.orphans.length === 1 ? 'directory' : 'directories'} (${formatBytes(report.totalOrphanBytes)} total):`,
  );
  for (const orphan of report.orphans) {
    lines.push(
      `  - [${orphan.category}] ${orphan.path} (${formatBytes(orphan.bytes)}) — ${orphan.reason}`,
    );
  }
  return lines.join('\n');
}

function isDirectExecution() {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(resolve(entryArg)) === realpathSync(selfPath);
  } catch {
    return resolve(entryArg) === resolve(selfPath);
  }
}

if (isDirectExecution()) {
  try {
    const cliOpts = parseCliArgs(process.argv.slice(2));
    const report = scanOrphanDirectories({
      homeDir: cliOpts.homeDir,
      repoRoot: cliOpts.repoRoot,
      boardPath: cliOpts.boardPath,
      minAgeMs: cliOpts.minAgeMs,
    });
    if (cliOpts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else process.stdout.write(`${formatHumanSummary(report)}\n`);
    if (cliOpts.failOnOrphan && report.orphans.length > 0) process.exitCode = 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`orphan-dir-inventory error: ${message}\n`);
    process.exitCode = 2;
  }
}
