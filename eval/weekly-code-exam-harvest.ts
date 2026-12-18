import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { LaneTask } from './harness/types.js';
import {
  type ScanCandidate,
  scanFixCandidates,
  type VerifyResult,
  verifyLaneTask,
} from './harvest-git.js';
import type { CodeCase } from './self-use/code-task.js';

export const TARGET_MIN_CASES = 80;
export const TARGET_MAX_CASES = 100;
export const DEFAULT_TARGET_CASES = 90;
export const DEFAULT_HOLDOUT_RATIO = 0.3;
export const HISTORY_LIMIT = 104;
export const MAX_AUTO_EXPAND_LIMIT = 4000;

function canonicalUserHome(): string {
  try {
    const infoHome = userInfo().homedir;
    if (typeof infoHome === 'string' && infoHome.length > 0) return infoHome;
  } catch {}
  return homedir();
}

export const DEFAULT_HISTORY_PATH = join(
  canonicalUserHome(),
  '.local/state/cairn/self-use/code-exam-history.json',
);

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_CASES_PATH = join(REPO_ROOT, 'eval/self-use/cases.json');

export interface HarvestArgs {
  repoRoot: string;
  ref: string;
  casesPath: string;
  seedCasesPath: string | null;
  historyPath: string;
  limit: number;
  minCases: number;
  maxCases: number;
  targetCases: number;
  maxAdd: number;
  maxCandidates: number;
  explicitLimit?: boolean;
  explicitMaxAdd?: boolean;
  explicitMaxCandidates?: boolean;
  holdoutRatio: number;
  commandTimeoutMs: number;
  dryRun: boolean;
  json: boolean;
  progress: boolean;
}

export interface PrunedEntry {
  id: string;
  reason: string;
}

export interface HarvestHistoryEntry {
  at: string;
  ref: string;
  headCommit: string;
  activeCases: number;
  devCases: number;
  holdoutCases: number;
  addedIds: string[];
  prunedIds: string[];
  prunedReasons: PrunedEntry[];
  candidatesScanned: number;
  candidatesRejected: number;
  targetBand: { min: number; max: number };
}

const harvestHistoryEntrySchema = z.object({
  at: z.string(),
  ref: z.string(),
  headCommit: z.string(),
  activeCases: z.number().int(),
  devCases: z.number().int(),
  holdoutCases: z.number().int(),
  addedIds: z.array(z.string()),
  prunedIds: z.array(z.string()),
  prunedReasons: z.array(z.object({ id: z.string(), reason: z.string() })).default([]),
  candidatesScanned: z.number().int(),
  candidatesRejected: z.number().int(),
  targetBand: z.object({ min: z.number().int(), max: z.number().int() }),
});

const harvestHistoryFileSchema = z.object({
  schema: z.literal('code-exam-history/1'),
  entries: z.array(harvestHistoryEntrySchema),
});

export interface HarvestDeps {
  scanFixCandidates?: typeof scanFixCandidates;
  verifyLaneTask?: typeof verifyLaneTask;
  commitExists?: (sha: string) => boolean;
  isAncestor?: (olderSha: string, newerSha: string) => boolean;
  pathExistsAtRef?: (path: string, ref?: string) => boolean;
  countProductionLines?: (parentCommit: string, fixCommit: string) => number;
  resolveHeadCommit?: () => string;
  now?: () => string;
}

export function parseHarvestArgs(argv: readonly string[]): HarvestArgs {
  const args: HarvestArgs = {
    repoRoot: REPO_ROOT,
    ref: 'HEAD',
    casesPath: DEFAULT_CASES_PATH,
    seedCasesPath: null,
    historyPath: DEFAULT_HISTORY_PATH,
    limit: 400,
    minCases: TARGET_MIN_CASES,
    maxCases: TARGET_MAX_CASES,
    targetCases: DEFAULT_TARGET_CASES,
    maxAdd: 50,
    maxCandidates: 120,
    holdoutRatio: DEFAULT_HOLDOUT_RATIO,
    commandTimeoutMs: 120_000,
    dryRun: false,
    json: false,
    progress: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--') continue;
    if (flag === '--dry-run') args.dryRun = true;
    else if (flag === '--json') args.json = true;
    else if (flag === '--progress') args.progress = true;
    else if (flag === '--repo') args.repoRoot = resolve(argv[++i] ?? args.repoRoot);
    else if (flag === '--ref') args.ref = argv[++i] ?? args.ref;
    else if (flag === '--cases') args.casesPath = resolve(argv[++i] ?? args.casesPath);
    else if (flag === '--seed-cases') args.seedCasesPath = resolve(argv[++i] ?? '');
    else if (flag === '--history') args.historyPath = resolve(argv[++i] ?? args.historyPath);
    else if (flag === '--limit') {
      args.limit = Number.parseInt(argv[++i] ?? '400', 10);
      args.explicitLimit = true;
    } else if (flag === '--min') args.minCases = Number.parseInt(argv[++i] ?? '80', 10);
    else if (flag === '--max') args.maxCases = Number.parseInt(argv[++i] ?? '100', 10);
    else if (flag === '--target') args.targetCases = Number.parseInt(argv[++i] ?? '90', 10);
    else if (flag === '--max-add') {
      args.maxAdd = Number.parseInt(argv[++i] ?? '50', 10);
      args.explicitMaxAdd = true;
    } else if (flag === '--max-candidates') {
      args.maxCandidates = Number.parseInt(argv[++i] ?? '120', 10);
      args.explicitMaxCandidates = true;
    } else if (flag === '--timeout-ms')
      args.commandTimeoutMs = Number.parseInt(argv[++i] ?? '120000', 10);
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (args.minCases < 1 || args.maxCases < args.minCases) {
    throw new Error(`invalid target band: min=${args.minCases} max=${args.maxCases}`);
  }
  args.targetCases = Math.max(args.minCases, Math.min(args.maxCases, args.targetCases));
  return args;
}

const PROD_REGRESSION_RE =
  /(?:auto:failure|regression|\bprod\b|production|self-use|scorecard|\bs2\d\d\b|#\d+)/i;

export function isProductionRegressionCommit(subject: string): boolean {
  return PROD_REGRESSION_RE.test(subject);
}

export function buildUserStyleRequest(subject: string, srcFiles: readonly string[]): string {
  const cleaned = subject
    .replace(/^fix(?:\([^)]+\))?:\s*/i, '')
    .replace(/\s*\((?:s\d+|#\d+)\)\s*$/gi, '')
    .replace(/\b[A-Za-z0-9._/-]+\.test\.(?:ts|tsx|mjs|js)\b/g, 'the relevant module')
    .replace(/\s+in\s+the relevant module\b/gi, '')
    .replace(/\b(?:[A-Za-z0-9._-]+\/)*([A-Za-z0-9._-]+)\.(?:ts|tsx|mjs|js|json)\b/g, '$1')
    .replace(/\b(?:apps|packages|scripts)\//g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const area = srcFiles[0]?.split('/').slice(0, 2).join('/') ?? 'the codebase';
  const sentence = cleaned.length > 0 ? cleaned : `resolve the reported bug in ${area}`;
  const capitalized = sentence.charAt(0).toUpperCase() + sentence.slice(1);
  return `${capitalized.replace(/\.$/, '')}. Add or update automated tests covering the regression and keep existing checks green.`;
}

export function candidateSlug(candidate: ScanCandidate): string {
  const raw = candidate.subject
    .replace(/^fix(?:\(([^)]+)\))?:\s*/i, (_, scope?: string) => (scope ? `${scope}-` : ''))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44)
    .replace(/-+$/, '');
  const base = raw.length > 0 ? raw : 'fix-case';
  return `${base}-${candidate.fixCommit.slice(0, 7)}`;
}

export function testCommandForFiles(testFiles: readonly string[]): string {
  const quoted = testFiles.map((f) => JSON.stringify(f)).join(' ');
  if (testFiles.every((f) => /\.test\.m?js$/.test(f))) {
    return `node --test ${quoted}`;
  }
  return `pnpm exec vitest run --maxWorkers=1 ${quoted}`;
}

export function candidateToLaneTask(
  candidate: ScanCandidate,
  id: string,
  existingTestFiles: readonly string[],
): { task: LaneTask; command: string; request: string } {
  const command = testCommandForFiles(candidate.testFiles);
  const request = buildUserStyleRequest(candidate.subject, candidate.srcFiles);
  const task: LaneTask = {
    kind: 'lane',
    id,
    instruction: request,
    timeoutMs: 120_000,
    source: {
      parentCommit: candidate.parentCommit,
      fixCommit: candidate.fixCommit,
      testFiles: [...candidate.testFiles],
      existingTestFiles: [...existingTestFiles],
    },
    checks: {
      files: [],
      commands: [command],
    },
    gate: true,
  };
  return { task, command, request };
}

function hiddenTestKey(tests: readonly string[]): string {
  return [...tests].sort().join('\u0000');
}

function admittedEpoch(c: CodeCase): number {
  const raw = c.admission?.admittedAt;
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function pruneObsoleteCases(
  cases: readonly CodeCase[],
  checks: {
    commitExists: (sha: string) => boolean;
    pathExistsAtRef: (path: string) => boolean;
  },
): { kept: CodeCase[]; pruned: PrunedEntry[] } {
  const pruned: PrunedEntry[] = [];
  const alive: CodeCase[] = [];

  for (const item of cases) {
    if (!checks.commitExists(item.parentCommit) || !checks.commitExists(item.fixCommit)) {
      pruned.push({ id: item.id, reason: 'missing-commit' });
      continue;
    }
    const anyTestAlive = item.hiddenTests.some((testPath) => checks.pathExistsAtRef(testPath));
    if (!anyTestAlive) {
      pruned.push({ id: item.id, reason: 'deleted-hidden-test' });
      continue;
    }
    alive.push(item);
  }

  const bestByTestKey = new Map<string, CodeCase>();
  for (const item of alive) {
    const key = hiddenTestKey(item.hiddenTests);
    const prev = bestByTestKey.get(key);
    if (!prev) {
      bestByTestKey.set(key, item);
      continue;
    }
    if (prev.split === 'holdout' && item.split !== 'holdout') continue;
    if (item.split === 'holdout' && prev.split !== 'holdout') {
      bestByTestKey.set(key, item);
      continue;
    }
    if (admittedEpoch(item) >= admittedEpoch(prev)) {
      bestByTestKey.set(key, item);
    }
  }

  const kept: CodeCase[] = [];
  for (const item of alive) {
    const winner = bestByTestKey.get(hiddenTestKey(item.hiddenTests));
    if (winner && winner.id !== item.id && item.split !== 'holdout') {
      pruned.push({ id: item.id, reason: `superseded-by:${winner.id}` });
      continue;
    }
    kept.push(item);
  }

  return { kept, pruned };
}

export function assignSplit(
  currentDev: number,
  currentHoldout: number,
  holdoutRatio = DEFAULT_HOLDOUT_RATIO,
): 'dev' | 'holdout' {
  const nextTotal = currentDev + currentHoldout + 1;
  return currentHoldout / nextTotal < holdoutRatio ? 'holdout' : 'dev';
}

export function enforceRollingCap(
  cases: readonly CodeCase[],
  maxCases: number,
  holdoutRatio = DEFAULT_HOLDOUT_RATIO,
): { kept: CodeCase[]; pruned: PrunedEntry[] } {
  if (cases.length <= maxCases) return { kept: [...cases], pruned: [] };
  const overflow = cases.length - maxCases;
  const maxHoldout = Math.round(maxCases * holdoutRatio) + 5;

  const devIndexed = cases
    .map((c, idx) => ({ c, idx }))
    .filter(({ c }) => c.split !== 'holdout')
    .sort((a, b) => admittedEpoch(a.c) - admittedEpoch(b.c) || a.idx - b.idx);

  const dropSet = new Set<string>();
  const pruned: PrunedEntry[] = [];

  for (const { c } of devIndexed) {
    if (dropSet.size >= overflow) break;
    dropSet.add(c.id);
    pruned.push({ id: c.id, reason: 'rolling-cap' });
  }

  if (dropSet.size < overflow) {
    const holdoutIndexed = cases
      .map((c, idx) => ({ c, idx }))
      .filter(({ c }) => c.split === 'holdout')
      .sort((a, b) => admittedEpoch(a.c) - admittedEpoch(b.c) || a.idx - b.idx);
    let remainingHoldout = holdoutIndexed.length;
    for (const { c } of holdoutIndexed) {
      if (dropSet.size >= overflow || remainingHoldout <= maxHoldout) break;
      dropSet.add(c.id);
      remainingHoldout -= 1;
      pruned.push({ id: c.id, reason: 'rolling-cap-holdout' });
    }
  }

  return {
    kept: cases.filter((c) => !dropSet.has(c.id)),
    pruned,
  };
}

export function readHarvestHistory(path = DEFAULT_HISTORY_PATH): HarvestHistoryEntry[] {
  try {
    const parsed = harvestHistoryFileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed.entries;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw error;
  }
}

function writeJsonAtomic(path: string, payload: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

function gitOk(repoRoot: string, args: readonly string[]): boolean {
  try {
    execFileSync('git', args, { cwd: repoRoot, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function defaultCountProductionLines(
  repoRoot: string,
  parentCommit: string,
  fixCommit: string,
): number {
  try {
    const raw = execFileSync('git', ['diff', '--numstat', parentCommit, fixCommit], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    let total = 0;
    for (const line of raw.split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const [added, deleted, file] = parts;
      if (!file || /\.test\.(?:ts|tsx|mjs|js)$/.test(file)) continue;
      const a = Number.parseInt(added ?? '0', 10);
      const d = Number.parseInt(deleted ?? '0', 10);
      if (Number.isFinite(a)) total += a;
      if (Number.isFinite(d)) total += d;
    }
    return Math.max(1, total);
  } catch {
    return 1;
  }
}

function loadExistingCases(casesPath: string, seedCasesPath: string | null): CodeCase[] {
  const fallbackSeed = seedCasesPath ?? DEFAULT_CASES_PATH;
  const sourcePath = existsSync(casesPath)
    ? casesPath
    : fallbackSeed && existsSync(fallbackSeed)
      ? fallbackSeed
      : null;
  if (!sourcePath) return [];
  const parsed = JSON.parse(readFileSync(sourcePath, 'utf8')) as { cases?: CodeCase[] };
  return Array.isArray(parsed.cases) ? parsed.cases : [];
}

function makeUniqueCaseId(baseId: string, usedIds: ReadonlySet<string>): string {
  if (!usedIds.has(baseId)) return baseId;
  let suffix = 2;
  while (usedIds.has(`${baseId}-${suffix}`)) suffix += 1;
  return `${baseId}-${suffix}`;
}

export function runWeeklyHarvest(args: HarvestArgs, deps: HarvestDeps = {}): HarvestHistoryEntry {
  const resolveRepoTop = (dir: string): string => {
    try {
      return execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return dir;
    }
  };
  const repoRoot = resolveRepoTop(args.repoRoot);
  const scanFn = deps.scanFixCandidates ?? scanFixCandidates;
  const verifyFn = deps.verifyLaneTask ?? verifyLaneTask;
  const commitExists =
    deps.commitExists ?? ((sha: string) => gitOk(repoRoot, ['cat-file', '-e', `${sha}^{commit}`]));
  const isAncestor =
    deps.isAncestor ??
    ((olderSha: string, newerSha: string) =>
      gitOk(repoRoot, ['merge-base', '--is-ancestor', olderSha, newerSha]));
  const pathExistsAtRef =
    deps.pathExistsAtRef ??
    ((path: string, ref = args.ref) => gitOk(repoRoot, ['cat-file', '-e', `${ref}:${path}`]));
  const countLines =
    deps.countProductionLines ??
    ((parentCommit: string, fixCommit: string) =>
      defaultCountProductionLines(repoRoot, parentCommit, fixCommit));
  const resolveHead =
    deps.resolveHeadCommit ??
    (() =>
      execFileSync('git', ['rev-parse', args.ref], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim());
  const nowIso = (deps.now ?? (() => new Date().toISOString()))();

  const existing = loadExistingCases(args.casesPath, args.seedCasesPath);
  const prunedInitial = pruneObsoleteCases(existing, {
    commitExists,
    pathExistsAtRef: (p) => pathExistsAtRef(p, args.ref),
  });
  const active: CodeCase[] = [...prunedInitial.kept];
  const prunedReasons: PrunedEntry[] = [...prunedInitial.pruned];

  const existingCommits = new Set(active.map((c) => c.fixCommit));
  const usedIds = new Set(active.map((c) => c.id));
  const activeTestKeys = new Map(active.map((c) => [hiddenTestKey(c.hiddenTests), c]));

  const deficitToTarget = Math.max(0, args.targetCases - active.length);
  const effectiveMaxAdd =
    !args.explicitMaxAdd && active.length < args.minCases
      ? Math.max(args.maxAdd, deficitToTarget)
      : args.maxAdd;
  const effectiveMaxCandidates =
    !args.explicitMaxCandidates && active.length < args.minCases
      ? Math.max(args.maxCandidates, effectiveMaxAdd * 4)
      : args.maxCandidates;

  const addedIds: string[] = [];
  const newlyAdmittedIds = new Set<string>();
  const seenCandidateCommits = new Set<string>();
  let candidatesRejected = 0;
  let candidatesAttempted = 0;
  let candidatesScanned = 0;
  let currentLimit = args.limit;
  let previousRawCount = -1;

  for (;;) {
    const rawCandidates = scanFn(repoRoot, { ref: args.ref, limit: currentLimit });
    candidatesScanned = rawCandidates.length;
    const unseen = rawCandidates.filter((c) => !seenCandidateCommits.has(c.fixCommit));
    for (const c of unseen) seenCandidateCommits.add(c.fixCommit);
    const prioritized = [...unseen].sort((a, b) => {
      const aPri = isProductionRegressionCommit(a.subject) ? 0 : 1;
      const bPri = isProductionRegressionCommit(b.subject) ? 0 : 1;
      return aPri - bPri;
    });

    for (const candidate of prioritized) {
      if (
        active.length >= args.targetCases ||
        addedIds.length >= effectiveMaxAdd ||
        candidatesAttempted >= effectiveMaxCandidates
      ) {
        break;
      }
      if (existingCommits.has(candidate.fixCommit)) continue;
      const candKey = hiddenTestKey(candidate.testFiles);
      const conflicting = activeTestKeys.get(candKey);
      if (conflicting) {
        if (conflicting.split === 'holdout') continue;
        if (newlyAdmittedIds.has(conflicting.id)) continue;
        if (!isAncestor(conflicting.fixCommit, candidate.fixCommit)) continue;
      }

      candidatesAttempted += 1;
      const id = makeUniqueCaseId(candidateSlug(candidate), usedIds);
      const existingTestsAtParent = candidate.testFiles.filter((p) =>
        pathExistsAtRef(p, candidate.parentCommit),
      );
      const { task, command, request } = candidateToLaneTask(candidate, id, existingTestsAtParent);

      const verdict: VerifyResult = verifyFn(task, repoRoot, {
        commandTimeoutMs: args.commandTimeoutMs,
      });
      if (args.progress) {
        process.stderr.write(
          `[harvest ${candidatesAttempted}/${effectiveMaxCandidates}] ${id}: ${verdict.ok ? 'ADMIT' : `REJECT(${verdict.reason ?? 'failed'})`} (active=${active.length + (verdict.ok ? 1 : 0)})\n`,
        );
      }
      if (!verdict.ok) {
        candidatesRejected += 1;
        continue;
      }

      if (conflicting && conflicting.split !== 'holdout') {
        const idx = active.findIndex((c) => c.id === conflicting.id);
        if (idx >= 0) {
          active.splice(idx, 1);
          prunedReasons.push({
            id: conflicting.id,
            reason: `superseded-by:${id}`,
          });
        }
      }

      const devCount = active.filter((c) => c.split !== 'holdout').length;
      const holdoutCount = active.filter((c) => c.split === 'holdout').length;
      const split = assignSplit(devCount, holdoutCount, args.holdoutRatio);
      usedIds.add(id);
      existingCommits.add(candidate.fixCommit);

      const nextCase: CodeCase = {
        id,
        split,
        request,
        parentCommit: candidate.parentCommit,
        fixCommit: candidate.fixCommit,
        hiddenTests: [...candidate.testFiles],
        command,
        productionLines: countLines(candidate.parentCommit, candidate.fixCommit),
        admission: {
          admittedAt: nowIso,
          parentFails: true,
          fixPasses: true,
          p2pParentPasses: true,
          p2pFixPasses: true,
        },
      };
      active.push(nextCase);
      activeTestKeys.set(candKey, nextCase);
      newlyAdmittedIds.add(id);
      addedIds.push(id);
    }

    const stillUnderBand = active.length < args.minCases;
    const hasBudget =
      addedIds.length < effectiveMaxAdd && candidatesAttempted < effectiveMaxCandidates;
    const canExpandLimit =
      !args.explicitLimit &&
      currentLimit < MAX_AUTO_EXPAND_LIMIT &&
      rawCandidates.length >= currentLimit &&
      rawCandidates.length > previousRawCount;
    if (!stillUnderBand || !hasBudget || !canExpandLimit) {
      break;
    }
    previousRawCount = rawCandidates.length;
    currentLimit = Math.min(currentLimit * 2, MAX_AUTO_EXPAND_LIMIT);
  }

  const capped = enforceRollingCap(active, args.maxCases, args.holdoutRatio);
  const finalCases = capped.kept;
  prunedReasons.push(...capped.pruned);

  const devCases = finalCases.filter((c) => c.split !== 'holdout').length;
  const holdoutCases = finalCases.filter((c) => c.split === 'holdout').length;

  const entry: HarvestHistoryEntry = {
    at: nowIso,
    ref: args.ref,
    headCommit: resolveHead(),
    activeCases: finalCases.length,
    devCases,
    holdoutCases,
    addedIds,
    prunedIds: prunedReasons.map((p) => p.id),
    prunedReasons,
    candidatesScanned,
    candidatesRejected,
    targetBand: { min: args.minCases, max: args.maxCases },
  };

  if (!args.dryRun) {
    writeJsonAtomic(args.casesPath, {
      schema: 'self-use-code-cases/1',
      cases: finalCases,
    });
    const history = [...readHarvestHistory(args.historyPath), entry].slice(-HISTORY_LIMIT);
    writeJsonAtomic(args.historyPath, {
      schema: 'code-exam-history/1',
      entries: history,
    });
  }

  return entry;
}

const isEntryPoint =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  const args = parseHarvestArgs(process.argv.slice(2));
  const summary = runWeeklyHarvest(args);
  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `code-exam weekly harvest: ${summary.activeCases} active cases (dev ${summary.devCases}, holdout ${summary.holdoutCases}, target ${summary.targetBand.min}-${summary.targetBand.max}); +${summary.addedIds.length} added, -${summary.prunedIds.length} pruned, ${summary.candidatesRejected} rejected`,
    );
  }
}
