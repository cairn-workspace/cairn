#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const ZERO_SHA_RE = /^0+$/;
export const DEFAULT_MAX_FILES = 20;
export const DEFAULT_MAX_LINES = 1000;
export const LARGE_PR_APPROVED_LABEL = 'large-pr-approved';

const EXCLUDED_LOCKFILE_RE =
  /(?:^|\/)(?:pnpm-lock\.yaml|Cargo\.lock|package-lock\.json|yarn\.lock|bun\.lockb?|Gemfile\.lock|poetry\.lock|uv\.lock)$/i;
const EXCLUDED_ASSET_RE =
  /\.(?:png|jpe?g|gif|webp|ico|icns|svg|wav|mp3|ogg|flac|mp4|mov|webm|pdf|woff2?|ttf|otf|eot|zip|tar|gz|tgz|7z|dmg|exe|dll|so|dylib|wasm|snap)$/i;
const SPLIT_CHECKLIST_RE =
  /(?:docs\/ops\/landing\.md|split[\s-]*(?:checklist|plan)|pull requests,\s*in order|partial-issue:|^\s*-\s*\[[ xX]\]\s+PR\s+\d+)/im;

function runGit(rootDir, args) {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function isExcludedPath(filePath) {
  const normalized = String(filePath ?? '')
    .replaceAll('\\', '/')
    .trim();
  if (!normalized) return true;
  return EXCLUDED_LOCKFILE_RE.test(normalized) || EXCLUDED_ASSET_RE.test(normalized);
}

export function parseNumstat(raw) {
  let files = 0;
  let lines = 0;
  let excludedFiles = 0;

  for (const line of String(raw ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const [addedRaw, deletedRaw, ...rest] = parts;
    const filePath = rest.join('\t').trim();
    if (addedRaw === '-' || deletedRaw === '-' || isExcludedPath(filePath)) {
      excludedFiles += 1;
      continue;
    }
    const added = Number.parseInt(addedRaw, 10);
    const deleted = Number.parseInt(deletedRaw, 10);
    files += 1;
    lines += (Number.isFinite(added) ? added : 0) + (Number.isFinite(deleted) ? deleted : 0);
  }

  return { files, lines, excludedFiles };
}

export function parseLabels(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim()).filter(Boolean);
  }
  const text = String(raw ?? '').trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item).trim()).filter(Boolean);
      }
    } catch {
      return [];
    }
  }
  return text
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function hasSplitChecklistNote(body) {
  return typeof body === 'string' && SPLIT_CHECKLIST_RE.test(body);
}

export function evaluatePrSize({
  files = 0,
  lines = 0,
  maxFiles = DEFAULT_MAX_FILES,
  maxLines = DEFAULT_MAX_LINES,
  labels = [],
  body = '',
  mode = 'warn',
} = {}) {
  const overFiles = files > maxFiles;
  const overLines = lines > maxLines;
  const normalizedLabels = parseLabels(labels).map((label) => label.toLowerCase());
  const approvedLabel = normalizedLabels.includes(LARGE_PR_APPROVED_LABEL);
  const splitNote = hasSplitChecklistNote(body);

  if (!overFiles && !overLines) {
    return { ok: true, status: 'PASS', files, lines, exemptReason: null, reason: null };
  }
  if (approvedLabel) {
    return {
      ok: true,
      status: 'PASS',
      files,
      lines,
      exemptReason: `label:${LARGE_PR_APPROVED_LABEL}`,
      reason: null,
    };
  }
  if (splitNote) {
    return {
      ok: true,
      status: 'PASS',
      files,
      lines,
      exemptReason: 'split-checklist',
      reason: null,
    };
  }

  const breaches = [];
  if (overFiles) breaches.push(`${files} changed files (limit ${maxFiles})`);
  if (overLines) breaches.push(`${lines} net changed lines (limit ${maxLines})`);
  const status = mode === 'enforce' ? 'FAIL' : 'WARN';
  const reason = `PR exceeds size threshold (${breaches.join(', ')}) without '${LARGE_PR_APPROVED_LABEL}' label or split checklist note. Split large changes into ordered PRs per docs/ops/landing.md ("Splitting a large issue").`;
  return { ok: false, status, files, lines, exemptReason: null, reason };
}

export function parseArgs(argv, env = process.env) {
  let rootDir = DEFAULT_ROOT;
  const prepushBase = (env.PREPUSH_BASE_SHA ?? '').trim();
  let baseRef = prepushBase.length > 0 && !ZERO_SHA_RE.test(prepushBase) ? prepushBase : null;
  let mode = (env.PR_SIZE_GATE_MODE ?? 'warn').trim().toLowerCase();
  let body = env.PR_BODY ?? '';
  let labels = parseLabels(env.PR_LABELS ?? '');
  let maxFiles = DEFAULT_MAX_FILES;
  let maxLines = DEFAULT_MAX_LINES;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') rootDir = resolve(argv[++i] ?? '');
    else if (arg === '--base') baseRef = argv[++i] ?? null;
    else if (arg === '--mode') mode = (argv[++i] ?? '').trim().toLowerCase();
    else if (arg === '--body') body = argv[++i] ?? '';
    else if (arg === '--labels') labels = parseLabels(argv[++i] ?? '');
    else if (arg === '--max-files') maxFiles = Number.parseInt(argv[++i] ?? '', 10);
    else if (arg === '--max-lines') maxLines = Number.parseInt(argv[++i] ?? '', 10);
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (mode !== 'warn' && mode !== 'enforce') {
    throw new Error(`Invalid --mode value: ${mode} (expected warn or enforce)`);
  }
  if (!Number.isInteger(maxFiles) || maxFiles <= 0) {
    throw new Error(`Invalid --max-files value: ${maxFiles}`);
  }
  if (!Number.isInteger(maxLines) || maxLines <= 0) {
    throw new Error(`Invalid --max-lines value: ${maxLines}`);
  }

  return { rootDir, baseRef, mode, body, labels, maxFiles, maxLines };
}

function resolveDiffRange(rootDir, baseRef) {
  if (baseRef) return `${baseRef}..HEAD`;
  try {
    runGit(rootDir, ['rev-parse', '--verify', 'origin/main']);
    return 'origin/main..HEAD';
  } catch {
    return 'HEAD~1..HEAD';
  }
}

export function runPrSizeSplitGate({
  rootDir = DEFAULT_ROOT,
  baseRef = null,
  mode = 'warn',
  body = '',
  labels = [],
  maxFiles = DEFAULT_MAX_FILES,
  maxLines = DEFAULT_MAX_LINES,
  log = (msg) => console.log(msg),
  warn = (msg) => console.warn(msg),
  error = (msg) => console.error(msg),
} = {}) {
  const range = resolveDiffRange(rootDir, baseRef);
  let rawNumstat = '';
  try {
    rawNumstat = runGit(rootDir, ['diff', '--numstat', range]);
  } catch {
    log('[pr-size-split-gate] files=0 lines=0 status=PASS');
    return { code: 0, ok: true, mode, files: 0, lines: 0, status: 'PASS' };
  }

  const { files, lines, excludedFiles } = parseNumstat(rawNumstat);
  const result = evaluatePrSize({ files, lines, maxFiles, maxLines, labels, body, mode });
  log(`[pr-size-split-gate] files=${files} lines=${lines} status=${result.status}`);

  if (result.ok) {
    return { code: 0, ok: true, mode, files, lines, excludedFiles, status: result.status, result };
  }
  if (mode === 'enforce') {
    error(`[pr-size-split-gate] FAIL: ${result.reason}`);
    return { code: 1, ok: false, mode, files, lines, excludedFiles, status: 'FAIL', result };
  }
  warn(`::warning title=PR size & split-checklist gate::${result.reason}`);
  return { code: 0, ok: false, mode, files, lines, excludedFiles, status: 'WARN', result };
}

const isEntrypoint =
  process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const parsed = parseArgs(process.argv.slice(2));
  const outcome = runPrSizeSplitGate(parsed);
  process.exit(outcome.code);
}
