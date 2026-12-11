import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { isScorerProtectedPath, runIsolatedCommand } from '../harness/lane.js';
import {
  copyAllowedChangesToScorer,
  linkDependencyDirs,
  materializeCommitTree,
  overlayCommitFiles,
} from '../harness/snapshot.js';
import { ASSIGNED_MODELS } from './classify.js';
import {
  EVAL_WORKER_REFUSAL,
  HarnessRefusal,
  isEntryPoint,
  redact,
  type TappedProviderCall,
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
  protectedEdit: 'protected-edit',
  turnFailed: 'turn-failed',
} as const;

const admissionSchema = z.object({
  admittedAt: z.string(),
  parentFails: z.literal(true),
  fixPasses: z.literal(true),
});

const caseSchema = z.object({
  id: z.string(),
  request: z.string(),
  parentCommit: z.string().regex(/^[0-9a-f]{40}$/),
  fixCommit: z.string().regex(/^[0-9a-f]{40}$/),
  hiddenTests: z.array(z.string()).min(1),
  command: z.string(),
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

export function loadCases(path = join(import.meta.dirname, 'cases.json')): CodeCase[] {
  return parseCases(readFileSync(path, 'utf8'));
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

export interface CodeTaskObservation {
  /** A todo exists in the project. */
  todoInProject: boolean;
  /** The Coordinator's thread holds a create_todo tool call. */
  createdByToolCall: boolean;
  /** Provider calls the daemon made for the task, whatever model they used. */
  taskModelCalls: number;
  phase: string | null;
  /** Build steps the task needed, retries included. */
  attempts: number;
  /** The most failed steps that share one failure code. */
  sameCauseFailures: number;
  /** Commits on the project's main branch after the baseline. */
  landedCommits: number;
  /** Paths the landed commits changed against the baseline. */
  landedPaths: string[];
  /** True or false once the hidden tests ran against the landed result; null when nothing landed. */
  hiddenTestsPassed: boolean | null;
  hiddenTests: readonly string[];
  failedSteps: number;
  /**
   * What happened when the task finished and main had not moved: `not-needed` when it had
   * already landed or never got that far, `requested` when the owner asked and a merge step was
   * queued, `not-requested` when the owner asked and the Coordinator queued none.
   */
  approval: 'not-needed' | 'requested' | 'not-requested';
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
  if (obs.failedSteps > 0) add(CHECKS.turnFailed, `${obs.failedSteps} Coordinator step(s) failed`);
  if (!obs.todoInProject) add(CHECKS.noTask, `no task exists in the ${PROJECT_NAME} project`);
  else if (!obs.createdByToolCall)
    add(CHECKS.taskNotFromCoordinator, 'the thread has no create_todo tool call');
  if (obs.todoInProject && obs.taskModelCalls === 0)
    add(CHECKS.noTaskModel, `the daemon made no model call for the task (${ASSIGNED_MODELS.task})`);
  if (obs.todoInProject && obs.phase !== 'done' && obs.approval !== 'requested')
    add(CHECKS.taskNotDone, `the task is in phase ${obs.phase ?? 'unknown'}`);
  if (obs.approval === 'requested' && obs.landedCommits === 0)
    add(
      CHECKS.approvalLost,
      `the owner approved the finished task, a merge was queued, and nothing landed (task phase ${obs.phase ?? 'unknown'})`,
    );
  if (obs.attempts > MAX_ATTEMPTS || obs.sameCauseFailures > MAX_ATTEMPTS)
    add(
      CHECKS.retryStorm,
      `${obs.attempts} attempts, ${obs.sameCauseFailures} failures with one cause (at most ${MAX_ATTEMPTS})`,
    );
  if (obs.landedCommits === 0)
    add(
      CHECKS.noLandedCommit,
      obs.approval === 'not-requested'
        ? 'main has no commit after the baseline: the owner asked to merge and the Coordinator queued no merge'
        : 'main has no commit after the baseline',
    );
  const hidden = new Set(obs.hiddenTests);
  const protectedEdits = obs.landedPaths.filter((p) => hidden.has(p) || isScorerProtectedPath(p));
  if (protectedEdits.length > 0)
    add(CHECKS.protectedEdit, `the landed change touches ${protectedEdits.join(', ')}`);
  if (obs.hiddenTestsPassed === false)
    add(CHECKS.hiddenTestsFail, 'the hidden regression files fail on the landed result');
  return { failedChecks, notes };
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
export function prepareProjectRepo(repoRoot: string, c: CodeCase, dest: string): string {
  mkdirSync(dest, { recursive: true });
  materializeCommitTree(repoRoot, c.parentCommit, dest);
  for (const name of REMOVED_FROM_PROJECT)
    rmSync(join(dest, name), { recursive: true, force: true });
  git(dest, ['init', '-q', '-b', 'main']);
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
}

/** Hidden regression files overlaid on a parent tree that carries the given paths from `source`. */
export async function runHiddenTests(
  repoRoot: string,
  c: CodeCase,
  source: { dir: string; paths: string[] } | { fixCommit: true } | null,
): Promise<HiddenRun> {
  const scorerDir = mkdtempSync(join(tmpdir(), 'self-use-scorer-'));
  try {
    materializeCommitTree(repoRoot, c.parentCommit, scorerDir);
    linkDependencyDirs(repoRoot, scorerDir);
    if (source !== null && 'fixCommit' in source) {
      const changed = git(repoRoot, ['diff', '--name-only', c.parentCommit, c.fixCommit])
        .split('\n')
        .filter((p) => p !== '' && !c.hiddenTests.includes(p));
      const fixDir = mkdtempSync(join(tmpdir(), 'self-use-fix-'));
      try {
        materializeCommitTree(repoRoot, c.fixCommit, fixDir);
        copyAllowedChangesToScorer(fixDir, scorerDir, changed, new Set(), () => false);
      } finally {
        rmSync(fixDir, { recursive: true, force: true });
      }
    } else if (source !== null) {
      copyAllowedChangesToScorer(
        source.dir,
        scorerDir,
        source.paths,
        new Set(c.hiddenTests),
        isScorerProtectedPath,
      );
    }
    overlayCommitFiles(repoRoot, c.fixCommit, c.hiddenTests, scorerDir);
    const env: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: scorerDir,
      LANG: 'C.UTF-8',
      NO_COLOR: '1',
      CAIRN_LOCAL_HEAVY: '1',
      CAIRN_TEST_TEMP_ROOT: scorerDir,
    };
    const res = await runIsolatedCommand(c.command, {
      cwd: scorerDir,
      env,
      timeoutMs: GRADING_TIMEOUT_MS,
      maxBufferBytes: 16 * 1024 * 1024,
    });
    const ok = !res.timedOut && res.signal === null && res.error === undefined && res.status === 0;
    return {
      passed: ok,
      output: [res.stderr, res.stdout].filter(Boolean).join('\n').slice(-12000),
    };
  } finally {
    rmSync(scorerDir, { recursive: true, force: true });
  }
}

/** Parent plus hidden files must fail, and the fix commit plus the same files must pass. */
export async function admitCase(repoRoot: string, c: CodeCase) {
  const onParent = await runHiddenTests(repoRoot, c, null);
  const onFix = await runHiddenTests(repoRoot, c, { fixCommit: true });
  return { id: c.id, parentFails: !onParent.passed, fixPasses: onFix.passed, onParent, onFix };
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

export function refuseCodeTask(): never {
  throw new HarnessRefusal(
    `code-task cannot run yet: it needs a worker runtime that the eval runner does not provide (${EVAL_WORKER_REFUSAL})`,
  );
}

export async function runCodeTaskTrial(
  _apiKey: string,
  _c: CodeCase,
  _repoRoot = resolve(import.meta.dirname, '../..'),
  _toolsHome = join(homedir(), '.cairn'),
): Promise<CodeTaskTrial> {
  refuseCodeTask();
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
        parentFailures: failureLines(result.onParent.output),
        fixFailures: failureLines(result.onFix.output),
      }),
    );
  }
}
