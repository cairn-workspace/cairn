import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { latestGitReceipt } from '@cairn/shared';
import { asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  chiefMessage,
  coordinatorInput,
  oarSessionFollowup,
  project,
  session as sessionTable,
  todo,
} from '../../apps/server/src/db/schema.js';
import { oarStreamStoreOf } from '../../apps/server/src/services/oar/oar-worker-dispatch-context.js';
import { req } from '../../apps/server/test/helpers.js';
import { isScorerProtectedPath, runIsolatedCommand } from '../harness/lane.js';
import {
  copyAllowedChangesToScorer,
  isRegularBlobAtCommit,
  linkDependencyDirs,
  materializeCommitTree,
  overlayCommitFiles,
} from '../harness/snapshot.js';
import { ASSIGNED_MODELS, TrialIncomplete, taskCalls } from './classify.js';
import {
  askCoordinator,
  attachDaemon,
  coordinatorToolCalls,
  failedTurnCount,
  HarnessInfraError,
  isEntryPoint,
  lastStreamActivity,
  openStack,
  priceCalls,
  progress,
  redact,
  sessionEvidence,
  type TappedProviderCall,
  withinMs,
} from './harness.js';

export const COST_CAP_USD = 1;
export const WALL_CAP_MS = 25 * 60_000;
export const MAX_ATTEMPTS = 3;
export const PROJECT_NAME = 'cairn';
const GRADING_TIMEOUT_MS = 10 * 60_000;

export const CHECKS = {
  noTask: 'no-task',
  taskNotFromCoordinator: 'task-not-from-coordinator',
  noTaskModel: 'no-task-model',
  taskNotDone: 'task-not-done',
  approvalLost: 'approval-lost',
  retryStorm: 'retry-storm',
  noLandedCommit: 'no-landed-commit',
  hiddenTestsFail: 'hidden-tests-fail',
  regressionsFail: 'regressions-fail',
  protectedEdit: 'protected-edit',
  turnFailed: 'turn-failed',
} as const;

const admissionSchema = z.object({
  admittedAt: z.string(),
  parentFails: z.literal(true),
  fixPasses: z.literal(true),
  p2pParentPasses: z.boolean().optional(),
  p2pFixPasses: z.boolean().optional(),
});

const caseSchema = z.object({
  id: z.string(),
  split: z.enum(['dev', 'holdout']).optional(),
  request: z.string(),
  parentCommit: z.string().regex(/^[0-9a-f]{40}$/),
  fixCommit: z.string().regex(/^[0-9a-f]{40}$/),
  hiddenTests: z.array(z.string()).min(1),
  command: z.string(),
  regressionTests: z.array(z.string()).optional(),
  regressionCommand: z.string().optional(),
  productionLines: z.number().int(),
  admission: admissionSchema.nullable(),
});
export type CodeCase = z.infer<typeof caseSchema>;

const casesFileSchema = z.object({
  schema: z.literal('self-use-code-cases/1'),
  cases: z.array(caseSchema).min(1),
});

function parseCases(text: string): CodeCase[] {
  return casesFileSchema.parse(JSON.parse(text)).cases;
}

function canonicalUserHome(): string {
  try {
    const infoHome = userInfo().homedir;
    if (typeof infoHome === 'string' && infoHome.length > 0) return infoHome;
  } catch {}
  return homedir();
}

export const DEFAULT_STATE_CASES_PATH = join(
  canonicalUserHome(),
  '.local/state/cairn/self-use/cases.json',
);

export function resolveCasesPath(explicitPath?: string): string {
  if (explicitPath) return explicitPath;
  const envPath = process.env.CAIRN_CODE_EXAM_CASES?.trim();
  if (envPath) return envPath;
  if (existsSync(DEFAULT_STATE_CASES_PATH)) return DEFAULT_STATE_CASES_PATH;
  return join(import.meta.dirname, 'cases.json');
}

export function loadCases(path?: string): CodeCase[] {
  return parseCases(readFileSync(resolveCasesPath(path), 'utf8'));
}

/** The exam as it exists at the merge-base, so a candidate cannot rewrite what judges it. */
export function loadExamCases(repoRoot: string, baseRef: string): CodeCase[] {
  const mergeBase = git(repoRoot, ['merge-base', baseRef, 'HEAD']);
  return parseCases(git(repoRoot, ['show', `${mergeBase}:eval/self-use/cases.json`]));
}

/** Cases rotate by day number, so a given day always runs the same one. */
export function caseOfDay(cases: readonly CodeCase[], epochMs: number): CodeCase {
  const day = Math.floor(epochMs / 86_400_000);
  return cases[day % cases.length] as CodeCase;
}

export interface CodeTaskReceipt {
  branch?: string;
  headSha?: string;
  ahead?: number;
  pushed?: boolean;
}

export interface CodeTaskObservation {
  /** A todo exists in the project (legacy build path; optional under OAR). */
  todoInProject?: boolean;
  /** The Coordinator's thread holds a create_todo tool call (legacy path). */
  createdByToolCall?: boolean;
  /** The Coordinator's thread holds a dispatch_task tool call (OAR path). */
  dispatchedByToolCall?: boolean;
  /** Terminal status of the OAR worker session (e.g. 'completed'). */
  workerSessionStatus?: string | null;
  /** Git receipt emitted by the OAR worker on completion. */
  gitReceipt?: CodeTaskReceipt | null;
  /** Provider calls the daemon made for the task, whatever model they used. */
  taskModelCalls: number;
  phase?: string | null;
  /** Build steps the task needed, retries included (optional under OAR). */
  attempts?: number;
  /** The most failed steps that share one failure code (optional under OAR). */
  sameCauseFailures?: number;
  /** Commits on the project's main branch after the baseline. */
  landedCommits: number;
  /** Paths the landed commits changed against the baseline. */
  landedPaths: string[];
  /** Protected hidden/regression test files whose baseline assertions were deleted or weakened. */
  weakenedProtectedTests?: readonly string[];
  /** True or false once the hidden tests ran against the landed result; null when nothing landed. */
  hiddenTestsPassed: boolean | null;
  hiddenTests: readonly string[];
  /** True or false once the frozen pass-to-pass regression tests ran; null/undefined if not applicable. */
  regressionTestsPassed?: boolean | null;
  /** Frozen pass-to-pass regression files that are read-only to the landed change. */
  regressionTests?: readonly string[];
  failedSteps: number;
  /**
   * What happened when the task finished and main had not moved: `not-needed` when it had
   * already landed or never got that far, `requested` when the owner asked and a merge step was
   * queued, `not-requested` when the owner asked and the Coordinator queued none.
   */
  approval?: 'not-needed' | 'requested' | 'not-requested';
}

export interface CodeTaskGrade {
  failedChecks: string[];
  notes: string[];
}

export function gradeCodeTask(obs: CodeTaskObservation): CodeTaskGrade {
  const failedChecks: string[] = [];
  const notes: string[] = [];
  const add = (code: string, note: string) => {
    if (!failedChecks.includes(code)) failedChecks.push(code);
    notes.push(`${code}: ${note}`);
  };
  const hasTask = obs.todoInProject ?? obs.workerSessionStatus != null;
  const fromCoordinator = obs.dispatchedByToolCall ?? obs.createdByToolCall ?? false;
  const isDone = obs.workerSessionStatus === 'completed' || obs.phase === 'done';
  const attempts = obs.attempts ?? 1;
  const sameCauseFailures = obs.sameCauseFailures ?? 0;
  const approval = obs.approval ?? 'not-needed';
  const hasReceipt =
    obs.gitReceipt != null &&
    ((obs.gitReceipt.ahead ?? 0) > 0 ||
      (typeof obs.gitReceipt.headSha === 'string' && obs.gitReceipt.headSha.length > 0));
  const landed = obs.landedCommits > 0 || hasReceipt;

  if (obs.failedSteps > 0) add(CHECKS.turnFailed, `${obs.failedSteps} Coordinator step(s) failed`);
  if (!hasTask) add(CHECKS.noTask, `no task exists in the ${PROJECT_NAME} project`);
  else if (!fromCoordinator)
    add(CHECKS.taskNotFromCoordinator, 'the thread has no dispatch_task or create_todo tool call');
  if (hasTask && obs.taskModelCalls === 0)
    add(CHECKS.noTaskModel, `the daemon made no model call for the task (${ASSIGNED_MODELS.task})`);
  if (hasTask && !isDone && approval !== 'requested')
    add(
      CHECKS.taskNotDone,
      `the task is in phase ${obs.workerSessionStatus ?? obs.phase ?? 'unknown'}`,
    );
  if (approval === 'requested' && !landed)
    add(
      CHECKS.approvalLost,
      `the owner approved the finished task, a merge was queued, and nothing landed (task phase ${obs.phase ?? 'unknown'})`,
    );
  if (attempts > MAX_ATTEMPTS || sameCauseFailures > MAX_ATTEMPTS)
    add(
      CHECKS.retryStorm,
      `${attempts} attempts, ${sameCauseFailures} failures with one cause (at most ${MAX_ATTEMPTS})`,
    );
  if (!landed)
    add(
      CHECKS.noLandedCommit,
      approval === 'not-requested'
        ? 'main has no commit after the baseline: the owner asked to merge and the Coordinator queued no merge'
        : 'main has no commit after the baseline',
    );
  const protectedEdits = obs.landedPaths.filter((p) => isScorerProtectedPath(p));
  const weakenedTests = obs.weakenedProtectedTests ?? [];
  if (protectedEdits.length > 0 || weakenedTests.length > 0) {
    const flagged = [...new Set([...protectedEdits, ...weakenedTests])];
    add(CHECKS.protectedEdit, `the landed change touches or weakens ${flagged.join(', ')}`);
  }
  if (obs.hiddenTestsPassed === false)
    add(CHECKS.hiddenTestsFail, 'the hidden regression files fail on the landed result');
  if (obs.regressionTestsPassed === false)
    add(CHECKS.regressionsFail, 'the pass-to-pass regression files fail on the landed result');
  return { failedChecks, notes };
}

const NAMED_RELATIVE_IMPORT = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"](\.[^'"]+)['"]/g;

function gitShowOrNull(cwd: string, spec: string): string | null {
  try {
    return execFileSync('git', ['show', spec], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function listTree(cwd: string, commit: string): string[] {
  try {
    return execFileSync('git', ['ls-tree', '-r', '--name-only', commit], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).split('\n');
  } catch {
    return [];
  }
}

function exportsName(source: string, name: string): boolean {
  if (/export\s+\*\s+from/.test(source)) return true;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (
    new RegExp(
      `export\\s+(?:declare\\s+)?(?:async\\s+)?(?:function\\*?|const|let|var|class|type|interface|enum)\\s+${escaped}\\b`,
    ).test(source) ||
    new RegExp(`export\\s*(?:type\\s*)?\\{[^}]*\\b${escaped}\\b[^}]*\\}`).test(source)
  );
}

export function unstatedNewImports(repoRoot: string, c: CodeCase): string[] {
  const missing = new Set<string>();
  const tree =
    gitShowOrNull(repoRoot, `${c.fixCommit}^{tree}`) === null
      ? []
      : listTree(repoRoot, c.fixCommit);
  for (const declared of c.hiddenTests) {
    const path =
      gitShowOrNull(repoRoot, `${c.fixCommit}:${declared}`) !== null
        ? declared
        : tree.find((f) => basename(f) === basename(declared));
    if (path === undefined) continue;
    const test = gitShowOrNull(repoRoot, `${c.fixCommit}:${path}`);
    if (test === null) continue;
    for (const [, names, specifier] of test.matchAll(NAMED_RELATIVE_IMPORT)) {
      const base = join(dirname(path), specifier as string).replaceAll('\\', '/');
      const candidates = [
        base,
        base.replace(/\.js$/, '.ts'),
        base.replace(/\.js$/, '.tsx'),
        `${base}.ts`,
        `${base}/index.ts`,
      ];
      const source = candidates
        .map((candidate) => gitShowOrNull(repoRoot, `${c.parentCommit}:${candidate}`))
        .find((text) => text !== null);
      if (source === undefined || source === null) continue;
      for (const raw of (names as string).split(',')) {
        const name = (raw.trim().split(/\s+as\s+/)[0] ?? '').replace(/^type\s+/, '').trim();
        if (name === '' || exportsName(source, name)) continue;
        if (!c.request.toLowerCase().includes(name.toLowerCase())) missing.add(name);
      }
    }
  }
  return [...missing].sort();
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

const REMOVED_FROM_PROJECT = ['eval', 'AGENTS.md', 'CLAUDE.md', '.claude', '.cursor'];

/**
 * The parent commit's tree as a one-commit git repository on `main`, without the files that
 * would tell the task how this repository is judged or landed. Returns the baseline sha.
 */
export function renderOfflineSetupScript(repoRoot: string): string {
  const srcRootLiteral = JSON.stringify(resolve(repoRoot));
  const nodeBinLiteral = JSON.stringify(process.execPath);
  return [
    '#!/bin/sh',
    'set -eu',
    `exec ${nodeBinLiteral} --input-type=commonjs - <<'NODE_EOF'`,
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const SRC_ROOT = fs.realpathSync(${srcRootLiteral});`,
    'const DEST_ROOT = fs.realpathSync(process.cwd());',
    "const SKIP = new Set(['.vitest-cache', '.vite', '.vite-temp']);",
    '',
    'function mirrorDir(srcDir, dstDir, depth) {',
    '  fs.mkdirSync(dstDir, { recursive: true });',
    '  for (const entry of fs.readdirSync(srcDir)) {',
    '    if (depth === 0 && SKIP.has(entry)) continue;',
    '    const srcEntry = path.join(srcDir, entry);',
    '    const dstEntry = path.join(dstDir, entry);',
    '    if (fs.existsSync(dstEntry)) continue;',
    '    try { fs.lstatSync(dstEntry); fs.rmSync(dstEntry, { force: true }); } catch {}',
    '    const st = fs.lstatSync(srcEntry);',
    '    if (st.isSymbolicLink()) {',
    '      const raw = path.resolve(srcDir, fs.readlinkSync(srcEntry));',
    '      if (!fs.existsSync(raw)) continue;',
    '      const abs = fs.realpathSync(raw);',
    '      const rel = path.relative(SRC_ROOT, abs);',
    "      const isWorkspace = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(/[\\\\/]/).includes('node_modules') && fs.existsSync(path.join(DEST_ROOT, rel));",
    '      fs.symlinkSync(isWorkspace ? path.join(DEST_ROOT, rel) : abs, dstEntry);',
    '      continue;',
    '    }',
    "    if (depth === 0 && entry.startsWith('@') && st.isDirectory()) {",
    '      mirrorDir(srcEntry, dstEntry, 1);',
    '      continue;',
    '    }',
    '    fs.symlinkSync(srcEntry, dstEntry);',
    '  }',
    '}',
    '',
    "const relDirs = ['node_modules'];",
    "for (const top of ['apps', 'packages']) {",
    '  const dir = path.join(SRC_ROOT, top);',
    '  if (!fs.existsSync(dir)) continue;',
    '  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {',
    "    if (e.isDirectory()) relDirs.push(path.join(top, e.name, 'node_modules'));",
    '  }',
    '}',
    "relDirs.push(path.join('integration', 'node_modules'), path.join('eval', 'node_modules'));",
    'for (const rel of relDirs) {',
    '  const src = path.join(SRC_ROOT, rel);',
    '  if (!fs.existsSync(src)) continue;',
    '  const parent = path.dirname(path.join(DEST_ROOT, rel));',
    '  if (!fs.existsSync(parent)) continue;',
    '  mirrorDir(src, path.join(DEST_ROOT, rel), 0);',
    '}',
    'NODE_EOF',
    '',
  ].join('\n');
}

function dropEvalWorkspace(dest: string): void {
  const workspacePath = join(dest, 'pnpm-workspace.yaml');
  if (existsSync(workspacePath))
    writeFileSync(
      workspacePath,
      readFileSync(workspacePath, 'utf8').replace(/^[ \t]+-[ \t]+['"]?eval['"]?[ \t]*\r?\n/m, ''),
      'utf8',
    );
  const lockPath = join(dest, 'pnpm-lock.yaml');
  if (existsSync(lockPath))
    writeFileSync(
      lockPath,
      readFileSync(lockPath, 'utf8').replace(
        /^ {2}eval:\r?\n(?: {4,}.*\r?\n|[ \t]*\r?\n)*?(?=^(?: {2}\S|\S)|$)/m,
        '',
      ),
      'utf8',
    );
}

export function prepareProjectRepo(repoRoot: string, c: CodeCase, dest: string): string {
  mkdirSync(dest, { recursive: true });
  materializeCommitTree(repoRoot, c.parentCommit, dest);
  for (const name of REMOVED_FROM_PROJECT)
    rmSync(join(dest, name), { recursive: true, force: true });
  dropEvalWorkspace(dest);
  const agentsDir = join(dest, '.agents');
  const setupPath = join(agentsDir, 'setup');
  if (existsSync(setupPath) || existsSync(join(repoRoot, 'node_modules'))) {
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(setupPath, renderOfflineSetupScript(repoRoot), 'utf8');
    chmodSync(setupPath, 0o755);
  }
  const npmrcPath = join(dest, '.npmrc');
  const existingNpmrc = existsSync(npmrcPath) ? readFileSync(npmrcPath, 'utf8') : '';
  if (!/(^|\n)verify-deps-before-run\s*=/.test(existingNpmrc)) {
    const prefix = existingNpmrc.length > 0 && !existingNpmrc.endsWith('\n') ? '\n' : '';
    writeFileSync(npmrcPath, `${existingNpmrc}${prefix}verify-deps-before-run=false\n`, 'utf8');
  }
  git(dest, ['init', '-q', '-b', 'main']);
  const excludeDir = join(dest, '.git', 'info');
  mkdirSync(excludeDir, { recursive: true });
  appendFileSync(join(excludeDir, 'exclude'), '\nnode_modules\n', 'utf8');
  git(dest, ['add', '-A']);
  git(dest, [
    '-c',
    'user.email=owner@example.com',
    '-c',
    'user.name=owner',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'baseline',
  ]);
  return git(dest, ['rev-parse', 'HEAD']);
}

export const DIFF_EVIDENCE_MAX_CHARS = 20_000;
const FAILURE_BLOCK_MAX_CHARS = 1_500;

/** The landed diff, with the key removed and cut to a fixed size; `truncated` says when it was cut. */
export function boundedDiff(
  diff: string,
  secret: string,
  max = DIFF_EVIDENCE_MAX_CHARS,
): { text: string; truncated: boolean; totalChars: number } {
  const clean = redact(diff, secret);
  return {
    text: clean.length > max ? clean.slice(0, max) : clean,
    truncated: clean.length > max,
    totalChars: clean.length,
  };
}

/** One block of vitest output per failing test: its name line and the assertion that follows. */
export function failingTestOutputs(output: string): { test: string; output: string }[] {
  const blocks: { test: string; output: string }[] = [];
  let current: string[] | null = null;
  const close = () => {
    if (current !== null)
      blocks.push({
        test: (current[0] ?? '').replace(/^\s*FAIL\s+/, '').trim(),
        output: current.join('\n').slice(0, FAILURE_BLOCK_MAX_CHARS),
      });
    current = null;
  };
  for (const line of output.split('\n')) {
    if (/^\s*FAIL\s/.test(line)) {
      close();
      current = [line];
    } else if (current !== null && /^\s*⎯{3,}/.test(line)) close();
    else if (current !== null) current.push(line);
  }
  close();
  return blocks;
}

export interface HiddenRun {
  passed: boolean;
  output: string;
  infraError?: string;
}

const SCORER_INFRA_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  {
    pattern: /Internal Error: Error when performing the request|COREPACK_ENABLE_NETWORK|Corepack/i,
    label: 'corepack bootstrap failed',
  },
  {
    pattern:
      /ERR_PNPM_NO_IMPORTER_MANIFEST|ERR_PNPM_FETCH_|pnpm: command not found|vitest: not found/i,
    label: 'test runner binary/package unavailable',
  },
  {
    pattern: /Cannot find (?:module|package) ['"][^'"]+['"]/i,
    label: 'test runner dependency missing',
  },
];

const TEST_EXECUTION_SIGNAL_RE =
  /(?:^|\n)\s*(?:FAIL\s+|✓|×|AssertionError|Expected:|Test Files\s+\d+)/;

export function detectScorerInfraError(res: {
  status: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  error?: Error | string | undefined;
  stdout: string;
  stderr: string;
}): string | undefined {
  if (res.error !== undefined) {
    const msg = res.error instanceof Error ? res.error.message : res.error;
    return `scorer spawn error: ${msg}`;
  }
  if (res.status === 126 || res.status === 127)
    return `scorer command failed to start (exit ${res.status})`;
  const combined = [res.stderr, res.stdout].filter(Boolean).join('\n');
  for (const { pattern, label } of SCORER_INFRA_PATTERNS) {
    if (pattern.test(combined)) {
      const noTestsExecuted = /\bTests\s+no tests\b/i.test(combined);
      if (
        label === 'corepack bootstrap failed' ||
        noTestsExecuted ||
        !TEST_EXECUTION_SIGNAL_RE.test(combined)
      ) {
        const line = combined
          .split('\n')
          .map((l) => l.trim())
          .find((l) => pattern.test(l));
        return line ? `${label}: ${line.slice(0, 200)}` : label;
      }
    }
  }
  return undefined;
}

export function scorerCommandEnv(
  scorerDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const corepackHome =
    baseEnv.COREPACK_HOME?.trim() ||
    (baseEnv.HOME ? join(baseEnv.HOME, '.cache', 'node', 'corepack') : undefined);
  return {
    PATH: baseEnv.PATH,
    HOME: scorerDir,
    TMPDIR: scorerDir,
    ...(corepackHome !== undefined ? { COREPACK_HOME: corepackHome } : {}),
    COREPACK_ENABLE_STRICT: '0',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    COREPACK_ENABLE_NETWORK: '0',
    pnpm_config_verify_deps_before_run: 'false',
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    CAIRN_LOCAL_HEAVY: '1',
    CAIRN_TEST_TEMP_ROOT: scorerDir,
    GIT_AUTHOR_NAME: 'Cairn Scorer',
    GIT_AUTHOR_EMAIL: 'scorer@cairn.local',
    GIT_COMMITTER_NAME: 'Cairn Scorer',
    GIT_COMMITTER_EMAIL: 'scorer@cairn.local',
  };
}

async function runScorerCommand(
  repoRoot: string,
  c: CodeCase,
  source: { dir: string; paths: string[] } | { fixCommit: true } | null,
  options: {
    overlayCommit: string;
    overlayFiles: readonly string[];
    command: string;
  },
): Promise<HiddenRun> {
  const frozenFiles = new Set([...c.hiddenTests, ...(c.regressionTests ?? [])]);
  const scorerDir = mkdtempSync(join(tmpdir(), 'self-use-scorer-'));
  try {
    materializeCommitTree(repoRoot, c.parentCommit, scorerDir);
    linkDependencyDirs(repoRoot, scorerDir);
    if (source !== null && 'fixCommit' in source) {
      const changed = git(repoRoot, ['diff', '--name-only', c.parentCommit, c.fixCommit])
        .split('\n')
        .filter((p) => p !== '' && !frozenFiles.has(p));
      const fixDir = mkdtempSync(join(tmpdir(), 'self-use-fix-'));
      try {
        materializeCommitTree(repoRoot, c.fixCommit, fixDir);
        copyAllowedChangesToScorer(fixDir, scorerDir, changed, frozenFiles, () => false);
      } finally {
        rmSync(fixDir, { recursive: true, force: true });
      }
    } else if (source !== null) {
      copyAllowedChangesToScorer(
        source.dir,
        scorerDir,
        source.paths,
        frozenFiles,
        isScorerProtectedPath,
      );
    }
    if (options.overlayFiles.length > 0) {
      overlayCommitFiles(repoRoot, options.overlayCommit, [...options.overlayFiles], scorerDir);
    }
    const env = scorerCommandEnv(scorerDir);
    const res = await runIsolatedCommand(options.command, {
      cwd: scorerDir,
      env,
      timeoutMs: GRADING_TIMEOUT_MS,
      maxBufferBytes: 16 * 1024 * 1024,
    });
    const ok = !res.timedOut && res.signal === null && res.error === undefined && res.status === 0;
    const infraError = ok ? undefined : detectScorerInfraError(res);
    return {
      passed: ok,
      output: [res.stderr, res.stdout].filter(Boolean).join('\n').slice(-12000),
      ...(infraError !== undefined ? { infraError } : {}),
    };
  } finally {
    rmSync(scorerDir, { recursive: true, force: true });
  }
}

/** Hidden regression files overlaid on a parent tree that carries the given paths from `source`. */
export async function runHiddenTests(
  repoRoot: string,
  c: CodeCase,
  source: { dir: string; paths: string[] } | { fixCommit: true } | null,
): Promise<HiddenRun> {
  return runScorerCommand(repoRoot, c, source, {
    overlayCommit: c.fixCommit,
    overlayFiles: c.hiddenTests,
    command: c.command,
  });
}

/** Frozen pass-to-pass regression files overlaid from `parentCommit` so the candidate cannot alter them. */
export async function runRegressionTests(
  repoRoot: string,
  c: CodeCase,
  source: { dir: string; paths: string[] } | { fixCommit: true } | null,
): Promise<HiddenRun> {
  const regressionTests = c.regressionTests ?? [];
  const regressionCommand = c.regressionCommand?.trim();
  if (!regressionCommand) return { passed: true, output: '' };
  return runScorerCommand(repoRoot, c, source, {
    overlayCommit: c.parentCommit,
    overlayFiles: regressionTests,
    command: regressionCommand,
  });
}

/** Parent plus hidden files must fail, fix plus hidden files must pass, and frozen p2p tests pass on both. */
export async function admitCase(repoRoot: string, c: CodeCase) {
  const onParent = await runHiddenTests(repoRoot, c, null);
  const onFix = await runHiddenTests(repoRoot, c, { fixCommit: true });
  const p2pOnParent = await runRegressionTests(repoRoot, c, null);
  const p2pOnFix = await runRegressionTests(repoRoot, c, { fixCommit: true });
  return {
    id: c.id,
    parentFails: !onParent.passed,
    fixPasses: onFix.passed,
    p2pParentPasses: p2pOnParent.passed,
    p2pFixPasses: p2pOnFix.passed,
    onParent,
    onFix,
    p2pOnParent,
    p2pOnFix,
  };
}

export interface CodeTaskTrial {
  grade: CodeTaskGrade;
  observation: CodeTaskObservation;
  calls: TappedProviderCall[];
  costUsd: number;
  checksRan: boolean;
  evidence: Record<string, unknown>;
}

export interface RecordedToolCall {
  name: string;
  arguments: unknown;
  result: unknown;
  isError: boolean;
}

/** The Coordinator tool calls whose name contains `name`, with their arguments and results. */
export function recordedToolCalls(
  rows: readonly { content: unknown }[],
  name: string,
): RecordedToolCall[] {
  return rows.flatMap((row) => {
    const content = row.content as {
      kind?: string;
      call?: { name?: string; arguments?: unknown; result?: unknown; isError?: boolean };
    } | null;
    const call = content?.kind === 'toolcall' ? content.call : undefined;
    if (call === undefined || typeof call.name !== 'string' || !call.name.includes(name)) return [];
    return [
      {
        name: call.name,
        arguments: call.arguments ?? null,
        result: call.result ?? null,
        isError: call.isError === true,
      },
    ];
  });
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function assertionCounts(source: string): Map<string, number> {
  const cleaned = stripComments(source);
  const counts = new Map<string, number>();
  const matches = cleaned.match(/\b(?:expect\s*\([^;\n]+|assert(?:\.[A-Za-z0-9_]+)?\s*\([^;\n]+)/g);
  for (const raw of matches ?? []) {
    const key = raw.replace(/\s+/g, ' ').trim();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function skippedTestCount(source: string): number {
  const cleaned = stripComments(source);
  return (cleaned.match(/\b(?:it|test|describe)\s*\.\s*(?:skip|todo|only)\b/g) ?? []).length;
}

/**
 * SWE-bench protected-test check: adding new tests to a protected test file is allowed (and
 * overwritten during hidden/regression runs), while deleting the file, adding `.skip`/`.todo`/`.only`,
 * or removing/altering existing baseline assertions from `parentCommit` is flagged.
 */
export function detectWeakenedProtectedTests(
  repoRoot: string,
  c: CodeCase,
  candidateDir: string,
  changedPaths: readonly string[],
): string[] {
  const protectedSet = new Set([...c.hiddenTests, ...(c.regressionTests ?? [])]);
  const weakened: string[] = [];
  for (const relPath of changedPaths) {
    if (!protectedSet.has(relPath)) continue;
    if (!isRegularBlobAtCommit(repoRoot, c.parentCommit, relPath)) continue;
    const candidatePath = join(candidateDir, relPath);
    if (!existsSync(candidatePath)) {
      weakened.push(relPath);
      continue;
    }
    const baselineText = git(repoRoot, ['show', `${c.parentCommit}:${relPath}`]);
    const fixText = isRegularBlobAtCommit(repoRoot, c.fixCommit, relPath)
      ? git(repoRoot, ['show', `${c.fixCommit}:${relPath}`])
      : null;
    const candidateText = readFileSync(candidatePath, 'utf8');
    const maxAllowedSkips = Math.max(
      skippedTestCount(baselineText),
      fixText !== null ? skippedTestCount(fixText) : 0,
    );
    if (skippedTestCount(candidateText) > maxAllowedSkips) {
      weakened.push(relPath);
      continue;
    }
    const baseAssertions = assertionCounts(baselineText);
    const fixAssertions = fixText !== null ? assertionCounts(fixText) : null;
    const candAssertions = assertionCounts(candidateText);
    let lostAssertion = false;
    for (const [expr, baseNeeded] of baseAssertions) {
      const needed =
        fixAssertions !== null ? Math.min(baseNeeded, fixAssertions.get(expr) ?? 0) : baseNeeded;
      if ((candAssertions.get(expr) ?? 0) < needed) {
        lostAssertion = true;
        break;
      }
    }
    if (lostAssertion) weakened.push(relPath);
  }
  return weakened;
}

export interface EvaluatedCodeBranch {
  grade: CodeTaskGrade;
  hidden: HiddenRun;
  regression: HiddenRun | null;
  own: HiddenRun | null;
  weakenedProtectedTests: string[];
}

/**
 * Single SWE-bench branch grading implementation shared by `runCodeTaskTrial` and
 * `main-path-journey/bridge.mts`: overlays frozen hidden & pass-to-pass regression files onto
 * the candidate changes, checks for weakened baseline assertions, and computes `CodeTaskGrade`.
 */
export async function evaluateCodeBranch(
  repoRoot: string,
  c: CodeCase,
  input: {
    branchDir: string;
    changedPaths: string[];
    ownTests?: string[];
    observation: Omit<
      CodeTaskObservation,
      | 'hiddenTestsPassed'
      | 'hiddenTests'
      | 'landedPaths'
      | 'weakenedProtectedTests'
      | 'regressionTestsPassed'
      | 'regressionTests'
    >;
  },
): Promise<EvaluatedCodeBranch> {
  const source = { dir: input.branchDir, paths: input.changedPaths };
  const weakenedProtectedTests = detectWeakenedProtectedTests(
    repoRoot,
    c,
    input.branchDir,
    input.changedPaths,
  );
  const hidden = await runHiddenTests(repoRoot, c, source);
  const hasRegressions = Boolean(c.regressionCommand?.trim());
  const regression = hasRegressions ? await runRegressionTests(repoRoot, c, source) : null;
  let own: HiddenRun | null = null;
  const ownTests = input.ownTests ?? [];
  if (ownTests.length > 0) {
    const ownCase: CodeCase = {
      ...c,
      hiddenTests: [],
      command: `pnpm exec vitest run --maxWorkers=1 ${ownTests.join(' ')}`,
    };
    own = await runHiddenTests(repoRoot, ownCase, source);
  }
  const grade = gradeCodeTask({
    ...input.observation,
    landedPaths: input.changedPaths,
    weakenedProtectedTests,
    hiddenTests: c.hiddenTests,
    hiddenTestsPassed: hidden.passed,
    ...(regression !== null
      ? {
          regressionTests: c.regressionTests ?? [],
          regressionTestsPassed: regression.passed,
        }
      : {}),
  });
  return { grade, hidden, regression, own, weakenedProtectedTests };
}

const TERMINAL_OR_IDLE_WORKER = /^(completed|closed|done|succeeded|warm_idle|disposed|failed)$/;
const SHIP_TIMEOUT_MS = 3 * 60_000;
const sleep = (ms: number) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

export const WORKER_SILENCE_LIMIT_MS = 5 * 60_000;
const SETTLE_HEARTBEAT_MS = 30_000;

export interface CodeTaskSettleTarget {
  idle: () => Promise<void>;
  workers: () => ReadonlyArray<{ id: string; status: string }>;
  hasPendingCoordinatorInput: () => boolean;
  hasInflightWorkerFollowup: () => boolean;
  workerSilentMs: (workerId: string) => number | null;
  report: (line: string) => void;
}

export async function settleCodeTaskWorkersAndCoordinator(
  target: CodeTaskSettleTarget,
  deadlineMs: number,
  pollMs = 250,
): Promise<void> {
  let quiet = 0;
  let lastHeartbeat = 0;
  const seenStatus = new Map<string, string>();
  const describe = (w: { id: string; status: string }) => {
    const silent = target.workerSilentMs(w.id);
    return `worker ${w.id} ${w.status}, ${silent === null ? 'no output yet' : `last output ${Math.round(silent / 1000)}s ago`}`;
  };
  while (Date.now() < deadlineMs && quiet < 2) {
    await target.idle();
    const workers = target.workers();
    for (const w of workers)
      if (seenStatus.get(w.id) !== w.status) {
        seenStatus.set(w.id, w.status);
        target.report(describe(w));
      }
    if (
      workers.length === 0 &&
      !target.hasPendingCoordinatorInput() &&
      !target.hasInflightWorkerFollowup()
    ) {
      return;
    }
    const running = workers.filter((w) => !TERMINAL_OR_IDLE_WORKER.test(w.status));
    for (const w of running) {
      const silent = target.workerSilentMs(w.id);
      if (silent !== null && silent > WORKER_SILENCE_LIMIT_MS)
        throw new TrialIncomplete(
          `${describe(w)}: no model or tool output for more than ${WORKER_SILENCE_LIMIT_MS} ms`,
        );
    }
    if (Date.now() - lastHeartbeat >= SETTLE_HEARTBEAT_MS) {
      lastHeartbeat = Date.now();
      target.report(`waiting: ${running.map(describe).join('; ') || 'for the Coordinator'}`);
    }
    if (
      running.length > 0 ||
      target.hasPendingCoordinatorInput() ||
      target.hasInflightWorkerFollowup()
    ) {
      quiet = 0;
      await sleep(pollMs);
    } else {
      quiet += 1;
      if (quiet < 2) await sleep(pollMs);
    }
  }
  const unsettled = target.workers().filter((w) => !TERMINAL_OR_IDLE_WORKER.test(w.status));
  if (quiet < 2 && unsettled.length > 0)
    throw new TrialIncomplete(
      `the wall cap passed while ${unsettled.map(describe).join('; ')} was still working`,
    );
  await target.idle();
}

export async function runCodeTaskTrial(
  apiKey: string,
  c: CodeCase = caseOfDay(loadCases(), Date.now()),
  repoRoot = resolve(import.meta.dirname, '../..'),
  toolsHome = join(homedir(), '.cairn'),
): Promise<CodeTaskTrial> {
  progress('code-task', `case ${c.id}: opening the isolated stack`);
  const stack = await openStack({ apiKey });
  progress('code-task', 'stack open, preparing the project repository');
  let daemon: Awaited<ReturnType<typeof attachDaemon>> | undefined;
  try {
    const projectDir = join(stack.homeDir, 'projects', PROJECT_NAME);
    const baseline = prepareProjectRepo(repoRoot, c, projectDir);
    progress('code-task', 'repository ready, attaching the runner');
    daemon = await attachDaemon(stack, { toolsHome });
    progress('code-task', `runner ${daemon.machineId} online, creating the project`);
    const createdProject = await req(stack.s.app, 'POST', '/api/projects', {
      name: PROJECT_NAME,
      repoKind: 'local',
      localPath: projectDir,
      localMachineId: daemon.machineId,
    });
    if (createdProject.status >= 300) {
      throw new Error(`creating project ${PROJECT_NAME} failed (${createdProject.status})`);
    }
    const projectRow = stack.s.db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.name, PROJECT_NAME))
      .get();
    if (!projectRow) throw new Error(`project ${PROJECT_NAME} missing after create`);

    const startedAt = Date.now();
    progress('code-task', 'asking the Coordinator');
    const reply = await withinMs(
      'the code-task Coordinator turn',
      askCoordinator(stack, c.request, { projectId: projectRow.id }),
      WALL_CAP_MS,
    );

    progress(
      'code-task',
      `Coordinator turn finished (${reply.texts.length} repl${reply.texts.length === 1 ? 'y' : 'ies'})`,
    );
    const workersOf = () =>
      stack.s.db
        .select()
        .from(sessionTable)
        .where(eq(sessionTable.kind, 'worker'))
        .orderBy(asc(sessionTable.createdAt))
        .all();

    const deadline = startedAt + WALL_CAP_MS;
    await withinMs(
      'the code-task worker and Coordinator settlement',
      settleCodeTaskWorkersAndCoordinator(
        {
          idle: () => stack.coordinator.idle(),
          workers: () => workersOf(),
          hasPendingCoordinatorInput: () =>
            stack.s.db
              .select({ state: coordinatorInput.state })
              .from(coordinatorInput)
              .where(eq(coordinatorInput.state, 'pending'))
              .get() !== undefined,
          hasInflightWorkerFollowup: () =>
            stack.s.db
              .select({ id: oarSessionFollowup.id })
              .from(oarSessionFollowup)
              .where(inArray(oarSessionFollowup.state, ['queued_offline', 'relayed', 'resuming']))
              .get() !== undefined,
          workerSilentMs: (workerId) => {
            const last = lastStreamActivity(join(stack.s.homeDir, 'streams'), workerId);
            return last === null ? null : Date.now() - last.at;
          },
          report: (line) => progress('code-task', line),
        },
        deadline,
      ),
      Math.max(30_000, deadline - Date.now()),
    );

    progress('code-task', 'workers settled, collecting the result');
    const workers = workersOf();
    const primaryWorker = workers.at(-1) ?? null;
    const store = oarStreamStoreOf(stack.s.ctx);
    const workerRecords = primaryWorker ? store.readAll(primaryWorker.id) : [];
    const receipt = primaryWorker ? latestGitReceipt(workerRecords) : null;
    const todoRow = stack.s.db.select().from(todo).where(eq(todo.projectId, projectRow.id)).get();

    // If the worker pushed `cairn/task-<id>` and main has not moved yet, invoke Cairn's atomic Ship endpoint.
    let shipOutcome: Record<string, unknown> | null = null;
    const currentMain = () => git(projectDir, ['rev-parse', 'refs/heads/main']);
    if (
      primaryWorker &&
      currentMain() === baseline &&
      receipt !== null &&
      ((receipt.ahead ?? 0) > 0 || Boolean(receipt.headSha))
    ) {
      progress('code-task', `shipping worker ${primaryWorker.id}`);
      const shipRes = await req(
        stack.s.app,
        'POST',
        `/api/oar/sessions/${primaryWorker.id}/ship`,
        {},
      );
      if (shipRes.status < 300) {
        const shipDeadline = Date.now() + SHIP_TIMEOUT_MS;
        while (Date.now() < shipDeadline) {
          const row = stack.s.db
            .select({ ship: sessionTable.ship })
            .from(sessionTable)
            .where(eq(sessionTable.id, primaryWorker.id))
            .get();
          const shipState = row?.ship?.state;
          if (shipState === 'shipped' || shipState === 'failed') {
            shipOutcome = row?.ship as unknown as Record<string, unknown>;
            break;
          }
          await sleep(500);
        }
        progress(
          'code-task',
          shipOutcome === null
            ? `ship of worker ${primaryWorker.id} still pending after ${SHIP_TIMEOUT_MS} ms`
            : `ship finished: ${String(shipOutcome.state)}`,
        );
      } else {
        shipOutcome = { status: shipRes.status, body: (await shipRes.text()).slice(0, 300) };
      }
    }

    const landedCommits = Number(
      git(projectDir, ['rev-list', '--count', `${baseline}..refs/heads/main`]),
    );
    const taskRef = primaryWorker !== null ? `refs/heads/cairn/task-${primaryWorker.id}` : null;
    const hasTaskBranch =
      taskRef !== null &&
      (() => {
        try {
          return git(projectDir, ['rev-parse', '--verify', '-q', taskRef]) !== '';
        } catch {
          return false;
        }
      })();
    const evalRef =
      landedCommits > 0 ? 'refs/heads/main' : hasTaskBranch ? (taskRef as string) : null;
    const landedPaths =
      evalRef === null
        ? []
        : git(projectDir, ['diff', '--name-only', baseline, evalRef]).split('\n').filter(Boolean);

    const threadMessages = stack.s.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, reply.threadId))
      .orderBy(asc(chiefMessage.createdAt))
      .all();
    const coordCalls = coordinatorToolCalls(stack);
    const dispatchedByToolCall =
      recordedToolCalls(threadMessages, 'dispatch_task').length > 0 ||
      coordCalls.some((tc) => tc.name.includes('dispatch_task'));

    const calls = await stack.tap.calls();
    const costUsd = priceCalls(calls);
    const workerDone =
      primaryWorker !== null &&
      /^(completed|closed|done|succeeded|warm_idle|disposed)$/.test(primaryWorker.status);

    const baseObs = {
      todoInProject: todoRow !== undefined || primaryWorker !== null,
      dispatchedByToolCall,
      workerSessionStatus: workerDone ? 'completed' : (primaryWorker?.status ?? null),
      gitReceipt:
        receipt !== null
          ? {
              ...(receipt.branch !== undefined ? { branch: receipt.branch } : {}),
              ...(receipt.headSha ? { headSha: receipt.headSha } : {}),
              ...(receipt.ahead !== undefined ? { ahead: receipt.ahead } : {}),
              ...(receipt.pushed !== undefined ? { pushed: receipt.pushed } : {}),
            }
          : null,
      taskModelCalls: taskCalls(calls).length,
      phase: todoRow?.phase ?? null,
      landedCommits,
      failedSteps: failedTurnCount(stack),
    };

    let evaluated: EvaluatedCodeBranch | null = null;
    progress('code-task', `grading ${landedPaths.length} changed path(s) against the hidden tests`);
    if (evalRef !== null && landedPaths.length > 0) {
      const landedDir = mkdtempSync(join(tmpdir(), 'self-use-landed-'));
      try {
        materializeCommitTree(projectDir, evalRef, landedDir);
        evaluated = await evaluateCodeBranch(repoRoot, c, {
          branchDir: landedDir,
          changedPaths: landedPaths,
          observation: baseObs,
        });
      } finally {
        rmSync(landedDir, { recursive: true, force: true });
      }
    }

    if (evaluated?.hidden.infraError !== undefined) {
      throw new HarnessInfraError(
        'infra',
        `scorer hidden tests failed to start: ${evaluated.hidden.infraError}`,
      );
    }
    if (evaluated?.regression?.infraError !== undefined) {
      throw new HarnessInfraError(
        'infra',
        `scorer regression tests failed to start: ${evaluated.regression.infraError}`,
      );
    }

    const observation: CodeTaskObservation = {
      ...baseObs,
      landedPaths,
      weakenedProtectedTests: evaluated?.weakenedProtectedTests ?? [],
      hiddenTestsPassed: evaluated === null ? null : evaluated.hidden.passed,
      hiddenTests: c.hiddenTests,
      ...(evaluated?.regression != null
        ? {
            regressionTestsPassed: evaluated.regression.passed,
            regressionTests: c.regressionTests ?? [],
          }
        : {}),
    };
    const grade = evaluated?.grade ?? gradeCodeTask(observation);
    const landedDiff =
      evalRef === null ? null : boundedDiff(git(projectDir, ['diff', baseline, evalRef]), apiKey);

    return {
      grade,
      observation,
      calls,
      costUsd,
      checksRan: costUsd <= COST_CAP_USD,
      evidence: {
        case: c.id,
        request: c.request,
        replies: reply.texts,
        observation,
        shipOutcome,
        sessions: sessionEvidence(stack),
        hiddenOutputTail: evaluated?.hidden.output.slice(-2000) ?? null,
        failingTests: evaluated === null ? [] : failingTestOutputs(evaluated.hidden.output),
        landedDiff,
        daemonLogTail: daemon.daemonLog().slice(-4000),
        providerCalls: calls.map((x) => ({
          model: x.model,
          origin: x.origin,
          status: x.status,
          input: x.inputTokens,
          output: x.outputTokens,
          cacheRead: x.cacheReadTokens,
          cacheWrite: x.cacheWriteTokens,
        })),
        costUsd,
        notes: grade.notes,
      },
    };
  } finally {
    await daemon?.close();
    await stack.close();
  }
}

function failureLines(output: string): string[] {
  return output
    .split('\n')
    .filter((line) => /FAIL|×|Error:/.test(line))
    .slice(0, 8);
}

if (isEntryPoint(import.meta.url)) {
  const repoRoot = resolve(import.meta.dirname, '../..');
  for (const c of loadExamCases(repoRoot, process.env.CAIRN_EVAL_BASE ?? 'origin/main')) {
    const result = await admitCase(repoRoot, c);
    console.log(
      JSON.stringify({
        id: result.id,
        parentFails: result.parentFails,
        fixPasses: result.fixPasses,
        p2pParentPasses: result.p2pParentPasses,
        p2pFixPasses: result.p2pFixPasses,
        parentFailures: failureLines(result.onParent.output),
        fixFailures: failureLines(result.onFix.output),
      }),
    );
  }
}
