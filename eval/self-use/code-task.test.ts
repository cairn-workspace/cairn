import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AGENT_TOOL_PUSH } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { workPolicy } from '../../apps/server/src/db/schema.js';
import { ASSIGNED_MODELS, taskCalls } from './classify.js';
import {
  admitCase,
  boundedDiff,
  CHECKS,
  type CodeCase,
  type CodeTaskObservation,
  caseOfDay,
  failingTestOutputs,
  gradeCodeTask,
  loadCases,
  MAX_ATTEMPTS,
  prepareProjectRepo,
  recordedToolCalls,
  runHiddenTests,
  runRegressionTests,
  scorerCommandEnv,
  unstatedNewImports,
} from './code-task.js';
import { openStack } from './harness.js';

const healthy = (): CodeTaskObservation => ({
  todoInProject: true,
  createdByToolCall: true,
  taskModelCalls: 12,
  phase: 'done',
  attempts: 1,
  sameCauseFailures: 0,
  landedCommits: 1,
  landedPaths: ['apps/server/src/services/schedules/schedules.ts'],
  hiddenTestsPassed: true,
  hiddenTests: ['apps/server/test/chief-schedule.test.ts'],
  failedSteps: 0,
  approval: 'not-needed',
});

function grade(overrides: Partial<CodeTaskObservation>): string[] {
  return gradeCodeTask({ ...healthy(), ...overrides }).failedChecks;
}

describe('the code task grader is green on a landed fix that passes the hidden files', () => {
  it('passes a healthy run', () => {
    expect(gradeCodeTask(healthy())).toEqual({ failedChecks: [], notes: [] });
  });

  it('accepts up to the attempt limit', () => {
    expect(grade({ attempts: MAX_ATTEMPTS, sameCauseFailures: MAX_ATTEMPTS })).toEqual([]);
  });
});

describe('each way the task can go wrong is red with its own code', () => {
  it('flags no task at all, and a task the Coordinator did not create through its tool', () => {
    expect(
      grade({
        todoInProject: false,
        phase: null,
        landedCommits: 0,
        landedPaths: [],
        hiddenTestsPassed: null,
        taskModelCalls: 0,
      }),
    ).toEqual([CHECKS.noTask, CHECKS.noLandedCommit]);
    expect(grade({ createdByToolCall: false })).toEqual([CHECKS.taskNotFromCoordinator]);
  });

  it('flags a task the daemon never made a model call for', () => {
    expect(grade({ taskModelCalls: 0 })).toEqual([CHECKS.noTaskModel]);
  });

  it('flags a world where only the Coordinator called the task model and no task ran', () => {
    const world = [1, 2, 3].map(() => ({
      model: ASSIGNED_MODELS.task,
      status: 200,
      origin: 'coordinator' as const,
    }));
    expect(grade({ taskModelCalls: taskCalls(world).length })).toEqual([CHECKS.noTaskModel]);
  });

  it('flags a task that did not reach done, and one that landed nothing', () => {
    expect(grade({ phase: 'failed' })).toEqual([CHECKS.taskNotDone]);
    expect(grade({ landedCommits: 0, landedPaths: [], hiddenTestsPassed: null })).toEqual([
      CHECKS.noLandedCommit,
    ]);
  });

  it('flags more attempts than the limit and one cause retried more than the limit', () => {
    expect(grade({ attempts: MAX_ATTEMPTS + 1 })).toEqual([CHECKS.retryStorm]);
    expect(grade({ sameCauseFailures: MAX_ATTEMPTS + 1 })).toEqual([CHECKS.retryStorm]);
  });

  it('flags hidden regression files that fail on the landed result', () => {
    expect(grade({ hiddenTestsPassed: false })).toEqual([CHECKS.hiddenTestsFail]);
  });

  it('allows adding tests to hidden test files (SWE-bench overlay mode) and flags only scorer-protected configs or weakened assertions', () => {
    expect(grade({ landedPaths: ['apps/server/test/chief-schedule.test.ts'] })).toEqual([]);
    expect(
      grade({
        landedPaths: ['apps/server/test/chief-schedule.test.ts'],
        weakenedProtectedTests: ['apps/server/test/chief-schedule.test.ts'],
      } as Partial<CodeTaskObservation>),
    ).toEqual([CHECKS.protectedEdit]);
    expect(grade({ landedPaths: ['package.json'] })).toEqual([CHECKS.protectedEdit]);
    expect(grade({ landedPaths: ['eval/self-use/cases.json'] })).toEqual([CHECKS.protectedEdit]);
    expect(grade({ landedPaths: ['apps/server/test/other.test.ts'] })).toEqual([]);
  });

  it('flags an approved task whose merge was queued and landed nothing, whatever phase it ends in', () => {
    const lost = {
      approval: 'requested' as const,
      landedCommits: 0,
      landedPaths: [],
      hiddenTestsPassed: null,
    };
    expect(grade({ ...lost, phase: 'failed' })).toEqual([
      CHECKS.approvalLost,
      CHECKS.noLandedCommit,
    ]);
    expect(grade({ ...lost, phase: 'done' })).toEqual([CHECKS.approvalLost, CHECKS.noLandedCommit]);
  });

  it('says when the owner asked to merge and the Coordinator queued no merge', () => {
    const none = {
      approval: 'not-requested' as const,
      landedCommits: 0,
      landedPaths: [],
      hiddenTestsPassed: null,
    };
    const graded = gradeCodeTask({ ...healthy(), ...none });
    expect(graded.failedChecks).toEqual([CHECKS.noLandedCommit]);
    expect(graded.notes.join(' ')).toContain('queued no merge');
  });

  it('accepts an approved task that landed', () => {
    expect(grade({ approval: 'requested' })).toEqual([]);
  });

  it('reads the Coordinator merge calls with their arguments and results', () => {
    const rows = [
      {
        content: {
          kind: 'toolcall',
          call: { name: 'create_todo', arguments: {}, result: { id: 't' } },
        },
      },
      {
        content: {
          kind: 'toolcall',
          call: {
            name: 'merge_builds',
            arguments: { buildIds: ['b1'] },
            result: { merges: [{ state: 'requested' }] },
          },
        },
      },
      { content: 'plain text' },
    ];
    expect(recordedToolCalls(rows, 'merge_builds')).toEqual([
      {
        name: 'merge_builds',
        arguments: { buildIds: ['b1'] },
        result: { merges: [{ state: 'requested' }] },
        isError: false,
      },
    ]);
  });

  it('flags a Coordinator turn that ended failed', () => {
    expect(grade({ failedSteps: 1 })).toEqual([CHECKS.turnFailed]);
  });
});

describe('the case pool', () => {
  const cases = loadCases(join(import.meta.dirname, 'cases.json'));

  it('holds at least 50 unique admitted cases partitioned into >=35 dev and >=15 holdout with symptom-only requests', () => {
    expect(cases.length).toBeGreaterThanOrEqual(50);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(new Set(cases.map((c) => c.fixCommit)).size).toBe(cases.length);
    const devCases = cases.filter((c) => c.split === 'dev');
    const holdoutCases = cases.filter((c) => c.split === 'holdout');
    expect(devCases.length).toBeGreaterThanOrEqual(35);
    expect(holdoutCases.length).toBeGreaterThanOrEqual(15);
    expect(devCases.length + holdoutCases.length).toBe(cases.length);
    for (const c of cases) {
      expect(c.productionLines, c.id).toBeGreaterThanOrEqual(30);
      expect(c.admission, `${c.id} must be admitted: parent red, fix green`).not.toBeNull();
      expect(c.admission?.parentFails, c.id).toBe(true);
      expect(c.admission?.fixPasses, c.id).toBe(true);
      expect(c.request, c.id).not.toMatch(/\.(ts|tsx|mjs|json)\b|apps\/|packages\/|scripts\//);
    }
  });

  it('resolves every hidden test, regression test, and command path inside each case pinned commit', () => {
    const repoRoot = join(import.meta.dirname, '../..');
    const missing: string[] = [];
    const hasCommit = (commit: string): boolean => {
      try {
        execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], {
          cwd: repoRoot,
          stdio: 'ignore',
        });
        return true;
      } catch {
        return false;
      }
    };
    const existsAt = (commit: string, file: string): boolean => {
      try {
        execFileSync('git', ['cat-file', '-e', `${commit}:${file}`], {
          cwd: repoRoot,
          stdio: 'ignore',
        });
        return true;
      } catch {
        return false;
      }
    };
    for (const c of cases) {
      const hasFix = hasCommit(c.fixCommit);
      const hasParent = hasCommit(c.parentCommit);
      for (const file of c.hiddenTests) {
        if (hasFix && !existsAt(c.fixCommit, file))
          missing.push(`${c.id} hiddenTest missing in fixCommit: ${file}`);
        if (!c.command.includes(file))
          missing.push(`${c.id} command missing hiddenTest path: ${file}`);
      }
      for (const file of c.regressionTests ?? []) {
        if (hasParent && !existsAt(c.parentCommit, file))
          missing.push(`${c.id} regressionTest missing in parentCommit: ${file}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('never asks a hidden test to import a name that the base commit lacks and the request does not state', () => {
    const repoRoot = join(import.meta.dirname, '../..');
    const unstated = cases.flatMap((c) => {
      const names = unstatedNewImports(repoRoot, c);
      return names.length === 0 ? [] : [`${c.id}: ${names.join(', ')}`];
    });
    expect(unstated).toEqual([]);
  });

  it('rotates by day number, so one day always runs the same case', () => {
    const day = 86_400_000;
    const picked = [0, 1, 2, cases.length].map((n) => caseOfDay(cases, n * day).id);
    expect(picked.slice(0, 3)).toEqual(cases.slice(0, 3).map((c) => c.id));
    expect(picked[3]).toBe(picked[0]);
    expect(caseOfDay(cases, 5 * day + 1000).id).toBe(caseOfDay(cases, 5 * day + 80_000_000).id);
  });

  it('audits every hidden test assertion against its case request so no hidden test checks an unstated requirement', () => {
    const repoRoot = join(import.meta.dirname, '../..');
    const requirementMap: Record<string, Array<{ assertion: RegExp; requestPhrase: RegExp }>> = {
      'failed-oar-ownership': [
        {
          assertion:
            /build\.id|row\.phase|ownershipOf|getTodo|afterWake|wakeInput|handoffUnclaimedOwnershipWake|handedOff|claimed|dueEvent|ownershipHandoffEventId|needsYou/,
          requestPhrase:
            /no legacy build row|coordinator ownership|watch provenance|live or parked|hand off to the owner/i,
        },
      ],
      'daemon-non-git-changes': [
        {
          assertion: /doneBodies\[0\]\?\.body\.hasChanges\)\.toBe\(true\)/,
          requestPhrase: /write_file|compared before and after the step/i,
        },
        {
          assertion: /doneBodies\[0\]\?\.body\.hasChanges\)\.toBe\(false\)/,
          requestPhrase: /only read things must still report no changes/i,
        },
      ],
      'oar-adapter-monotonic-seq': [
        {
          assertion: /records\.map\(\(record\) => record\.kind\)\)\.toEqual\(\['error', 'tool'\]\)/,
          requestPhrase: /error and terminal tool records/i,
        },
        {
          assertion: /records\.map\(\(record\) => record\.oarSeq\)\)\.toEqual\(\[0, 1\]\)/,
          requestPhrase: /strictly monotonic sequence numbers \[0, 1\]/i,
        },
      ],
    };

    for (const c of cases) {
      const rules = requirementMap[c.id];
      if (!rules) continue;
      const hasCommits = (() => {
        try {
          execFileSync('git', ['cat-file', '-e', `${c.parentCommit}^{commit}`], {
            cwd: repoRoot,
            stdio: 'ignore',
          });
          execFileSync('git', ['cat-file', '-e', `${c.fixCommit}^{commit}`], {
            cwd: repoRoot,
            stdio: 'ignore',
          });
          return true;
        } catch {
          return false;
        }
      })();
      if (!hasCommits) continue;
      const diff = execFileSync(
        'git',
        ['diff', '-U3', c.parentCommit, c.fixCommit, '--', ...c.hiddenTests],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      const addedSource = diff
        .split('\n')
        .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
        .map((line) => line.slice(1))
        .join('\n');
      const addedAssertions = (addedSource.match(/\bexpect\([\s\S]*?\);/g) ?? []).map((stmt) =>
        stmt.replace(/\s+/g, ' ').trim(),
      );
      expect(addedAssertions.length, `${c.id} must add hidden assertions`).toBeGreaterThan(0);

      for (const assertionLine of addedAssertions) {
        const matchedRule = (rules ?? []).find((r) => r.assertion.test(assertionLine));
        expect(
          matchedRule,
          `case ${c.id} has an unmapped hidden assertion: ${assertionLine}`,
        ).toBeDefined();
        expect(
          matchedRule?.requestPhrase.test(c.request),
          `case ${c.id} request does not cover hidden assertion "${assertionLine}" (expected ${String(matchedRule?.requestPhrase)})`,
        ).toBe(true);
      }
      for (const rule of rules ?? []) {
        expect(
          rule.requestPhrase.test(c.request),
          `case ${c.id} request omits required behavior ${String(rule.requestPhrase)}`,
        ).toBe(true);
      }
    }
  });
});

describe('the task project', () => {
  let root: string | undefined;
  afterEach(() => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  }

  it('is the parent tree as one commit on main, without the files that say how it is judged', () => {
    root = mkdtempSync(join(tmpdir(), 'code-task-repo-'));
    const source = join(root, 'source');
    mkdirSync(source);
    git(source, 'init', '-q', '-b', 'main');
    for (const [path, text] of Object.entries({
      'src/a.ts': 'export const a = 1;\n',
      'eval/self-use/cases.json': '{}',
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - eval\n  - integration\n',
      'pnpm-lock.yaml':
        "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      a:\n        version: 1\n\n  eval:\n    dependencies:\n      b:\n        version: 2\n    devDependencies:\n      c:\n        version: 3\n\n  integration:\n    dependencies:\n      d:\n        version: 4\n\npackages:\n\n  a@1: {}\n",
      'AGENTS.md': 'rules',
      'CLAUDE.md': 'rules',
      '.agents/skills/x.md': 'skill',
    })) {
      mkdirSync(dirname(join(source, path)), { recursive: true });
      writeFileSync(join(source, path), text);
    }
    git(source, 'add', '-A');
    git(source, '-c', 'user.email=a@b.c', '-c', 'user.name=n', 'commit', '-qm', 'parent');
    const parent = git(source, 'rev-parse', 'HEAD');
    const c = { parentCommit: parent } as CodeCase;
    const dest = join(root, 'project');
    const baseline = prepareProjectRepo(source, c, dest);
    expect(git(dest, 'rev-parse', 'main')).toBe(baseline);
    expect(git(dest, 'rev-list', '--count', 'main')).toBe('1');
    expect(git(dest, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(dest, 'src/a.ts'))).toBe(true);
    for (const gone of ['eval', 'AGENTS.md', 'CLAUDE.md', '.claude'])
      expect(existsSync(join(dest, gone)), gone).toBe(false);
    expect(readFileSync(join(dest, 'pnpm-workspace.yaml'), 'utf8')).not.toMatch(/^\s*- eval\s*$/m);
    const lock = readFileSync(join(dest, 'pnpm-lock.yaml'), 'utf8');
    expect(lock).not.toMatch(/^ {2}eval:/m);
    expect(lock).toMatch(/^ {2}integration:/m);
    expect(lock).toMatch(/^ {2}\.:/m);
  });

  it('drops the eval importer from pnpm-lock.yaml even when it is the final importer before packages', () => {
    root = mkdtempSync(join(tmpdir(), 'code-task-lock-'));
    const source = join(root, 'source');
    mkdirSync(source);
    git(source, 'init', '-q', '-b', 'main');
    for (const [path, text] of Object.entries({
      'src/a.ts': 'export const a = 1;\n',
      'eval/self-use/cases.json': '{}',
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - eval\n',
      'pnpm-lock.yaml':
        "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      a:\n        version: 1\n\n  eval:\n    dependencies:\n      b:\n        version: 2\n\npackages:\n\n  a@1: {}\n",
    })) {
      mkdirSync(dirname(join(source, path)), { recursive: true });
      writeFileSync(join(source, path), text);
    }
    git(source, 'add', '-A');
    git(source, '-c', 'user.email=a@b.c', '-c', 'user.name=n', 'commit', '-qm', 'parent');
    const parent = git(source, 'rev-parse', 'HEAD');
    const dest = join(root, 'project');
    prepareProjectRepo(source, { parentCommit: parent } as CodeCase, dest);
    const lock = readFileSync(join(dest, 'pnpm-lock.yaml'), 'utf8');
    expect(lock).not.toMatch(/^ {2}eval:/m);
    expect(lock).toMatch(/^ {2}\.:/m);
    expect(lock).toMatch(/^packages:/m);
  });

  it('isolates node_modules per entry, rewrites workspace symlinks to the worktree, and disables pnpm verify-deps-before-run', () => {
    root = mkdtempSync(join(tmpdir(), 'code-task-setup-'));
    const source = join(root, 'source');
    mkdirSync(join(source, 'packages/shared'), { recursive: true });
    mkdirSync(join(source, 'apps/daemon'), { recursive: true });
    writeFileSync(join(source, 'packages/shared/index.ts'), 'export const v = 1;\n');
    writeFileSync(join(source, 'apps/daemon/index.ts'), 'export const d = 1;\n');
    git(source, 'init', '-q', '-b', 'main');
    git(source, 'add', '-A');
    git(source, '-c', 'user.email=a@b.c', '-c', 'user.name=n', 'commit', '-qm', 'parent');
    const parent = git(source, 'rev-parse', 'HEAD');

    // Simulate installed node_modules in the host checkout with a workspace symlink.
    mkdirSync(join(source, 'node_modules/vitest'), { recursive: true });
    writeFileSync(join(source, 'node_modules/vitest/index.js'), 'module.exports = {};\n');
    mkdirSync(join(source, 'apps/daemon/node_modules/@cairn'), { recursive: true });
    symlinkSync(
      join(source, 'packages/shared'),
      join(source, 'apps/daemon/node_modules/@cairn/shared'),
    );

    const dest = join(root, 'project');
    prepareProjectRepo(source, { parentCommit: parent } as CodeCase, dest);
    execFileSync(join(dest, '.agents', 'setup'), [], { cwd: dest, stdio: 'pipe' });

    expect(readFileSync(join(dest, '.npmrc'), 'utf8')).toContain('verify-deps-before-run=false');
    expect(lstatSync(join(dest, 'node_modules')).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(dest, 'node_modules/vitest')).isSymbolicLink()).toBe(true);
    expect(realpathSync(join(dest, 'apps/daemon/node_modules/@cairn/shared'))).toBe(
      realpathSync(join(dest, 'packages/shared')),
    );
  });
});

describe('the isolated stack starts like a real server', () => {
  it('gives the session work policy the default push tool, so a finished task can be pushed and merged', async () => {
    const stack = await openStack({ apiKey: 'unused' });
    try {
      const policy = stack.s.db
        .select()
        .from(workPolicy)
        .where(eq(workPolicy.use, 'session'))
        .get();
      expect(policy?.tools).toContain(AGENT_TOOL_PUSH);
    } finally {
      await stack.close();
    }
  });
});

describe('the evidence a red code-task run keeps', () => {
  it('keeps the landed diff without the key and says when it was cut', () => {
    const diff = `+const key = 'sk-ant-secret-123';\n${'x'.repeat(100)}`;
    const cut = boundedDiff(diff, 'sk-ant-secret-123', 50);
    expect(cut.text).not.toContain('sk-ant-secret-123');
    expect(cut.truncated).toBe(true);
    expect(cut.text).toHaveLength(50);
    expect(cut.totalChars).toBeGreaterThan(50);
    expect(boundedDiff('small', 'k').truncated).toBe(false);
  });

  it('keeps the output of each failing hidden test', () => {
    const output = [
      ' FAIL  a.test.ts > suite > first test',
      'AssertionError: expected false to be true',
      '    384| expect(x).toBe(true)',
      '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯⎯⎯',
      ' FAIL  a.test.ts > suite > second test',
      'AssertionError: expected true to be false',
      '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/2]⎯⎯⎯',
      ' Test Files  1 failed',
    ].join('\n');
    const blocks = failingTestOutputs(output);
    expect(blocks.map((b) => b.test)).toEqual([
      'a.test.ts > suite > first test',
      'a.test.ts > suite > second test',
    ]);
    expect(blocks[0]?.output).toContain('expect(x).toBe(true)');
    expect(blocks[1]?.output).not.toContain('Test Files');
  });
});

describe('OAR code-task grading with frozen pass-to-pass regressions (s16)', () => {
  let root: string | undefined;
  afterEach(() => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  }

  it('grades an OAR trial with dispatch_task, completed worker session, and git receipt without create_todo/merge_builds/build rows', () => {
    const graded = gradeCodeTask({
      dispatchedByToolCall: true,
      workerSessionStatus: 'completed',
      gitReceipt: {
        branch: 'cairn/task-oar-1',
        headSha: 'a'.repeat(40),
        ahead: 1,
        pushed: true,
      },
      taskModelCalls: 5,
      landedCommits: 1,
      landedPaths: ['src/add.ts'],
      hiddenTestsPassed: true,
      hiddenTests: ['test/add.test.mjs'],
      regressionTestsPassed: true,
      regressionTests: ['test/mul.test.mjs'],
      failedSteps: 0,
    });
    expect(graded).toEqual({ failedChecks: [], notes: [] });
  });

  it('flags regressions-fail in a two-commit temp repo when src/add.ts is fixed but src/mul.ts breaks, admits p2p, and keeps regression files read-only', async () => {
    root = mkdtempSync(join(tmpdir(), 'code-task-p2p-'));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    const write = (dir: string, rel: string, text: string) => {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), text);
    };
    write(repo, 'src/add.ts', 'export const add = (a, b) => a - b;\n');
    write(repo, 'src/mul.ts', 'export const mul = (a, b) => a * b;\n');
    write(
      repo,
      'test/add.test.mjs',
      "import assert from 'node:assert/strict';\nimport { add } from '../src/add.ts';\nassert.equal(add(2, 3), 5);\n",
    );
    write(
      repo,
      'test/mul.test.mjs',
      "import assert from 'node:assert/strict';\nimport { mul } from '../src/mul.ts';\nassert.equal(mul(2, 3), 6);\n",
    );
    git(repo, 'add', '-A');
    git(
      repo,
      '-c',
      'user.email=a@b.c',
      '-c',
      'user.name=n',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'parent',
    );
    const parentCommit = git(repo, 'rev-parse', 'HEAD');

    write(repo, 'src/add.ts', 'export const add = (a, b) => a + b;\n');
    git(repo, 'add', '-A');
    git(
      repo,
      '-c',
      'user.email=a@b.c',
      '-c',
      'user.name=n',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'fix',
    );
    const fixCommit = git(repo, 'rev-parse', 'HEAD');

    const c: CodeCase = {
      id: 'add-without-breaking-mul',
      request: 'Fix addition without breaking multiplication.',
      parentCommit,
      fixCommit,
      hiddenTests: ['test/add.test.mjs'],
      command: 'node test/add.test.mjs',
      regressionTests: ['test/mul.test.mjs'],
      regressionCommand: 'node test/mul.test.mjs',
      productionLines: 30,
      admission: null,
    };

    const admitted = await admitCase(repo, c);
    expect(admitted.parentFails).toBe(true);
    expect(admitted.fixPasses).toBe(true);
    expect(admitted.p2pParentPasses).toBe(true);
    expect(admitted.p2pFixPasses).toBe(true);

    // Landed candidate fixes src/add.ts, breaks src/mul.ts, AND tries to weaken test/mul.test.mjs.
    const candidate = join(root, 'candidate');
    mkdirSync(candidate);
    write(candidate, 'src/add.ts', 'export const add = (a, b) => a + b;\n');
    write(candidate, 'src/mul.ts', 'export const mul = (a, b) => a + b;\n');
    write(candidate, 'test/mul.test.mjs', '// weakened by candidate\n');

    const hiddenRes = await runHiddenTests(repo, c, {
      dir: candidate,
      paths: ['src/add.ts', 'src/mul.ts', 'test/mul.test.mjs'],
    });
    expect(hiddenRes.passed).toBe(true);

    const regRes = await runRegressionTests(repo, c, {
      dir: candidate,
      paths: ['src/add.ts', 'src/mul.ts', 'test/mul.test.mjs'],
    });
    expect(regRes.passed).toBe(false);

    const mod = await import('./code-task.js');
    const weakened =
      typeof (mod as { detectWeakenedProtectedTests?: unknown }).detectWeakenedProtectedTests ===
      'function'
        ? (
            mod as {
              detectWeakenedProtectedTests: (
                repoRoot: string,
                codeCase: CodeCase,
                candidateDir: string,
                changedPaths: readonly string[],
              ) => string[];
            }
          ).detectWeakenedProtectedTests(repo, c, candidate, [
            'src/add.ts',
            'src/mul.ts',
            'test/mul.test.mjs',
          ])
        : [];
    expect(weakened).toEqual(['test/mul.test.mjs']);

    // Adding a brand-new assertion to test/add.test.mjs without weakening baseline assertions is allowed.
    const additiveCandidate = join(root, 'candidate-additive');
    mkdirSync(additiveCandidate);
    write(additiveCandidate, 'src/add.ts', 'export const add = (a, b) => a + b;\n');
    write(
      additiveCandidate,
      'test/add.test.mjs',
      "import assert from 'node:assert/strict';\nimport { add } from '../src/add.ts';\nassert.equal(add(2, 3), 5);\nassert.equal(add(0, 0), 0);\n",
    );
    const additiveWeakened =
      typeof (mod as { detectWeakenedProtectedTests?: unknown }).detectWeakenedProtectedTests ===
      'function'
        ? (
            mod as {
              detectWeakenedProtectedTests: (
                repoRoot: string,
                codeCase: CodeCase,
                candidateDir: string,
                changedPaths: readonly string[],
              ) => string[];
            }
          ).detectWeakenedProtectedTests(repo, c, additiveCandidate, [
            'src/add.ts',
            'test/add.test.mjs',
          ])
        : ['unimplemented'];
    expect(additiveWeakened).toEqual([]);

    const graded = gradeCodeTask({
      dispatchedByToolCall: true,
      workerSessionStatus: 'completed',
      gitReceipt: { branch: 'cairn/task-1', headSha: fixCommit, ahead: 1, pushed: true },
      taskModelCalls: 3,
      landedCommits: 1,
      landedPaths: ['src/add.ts', 'src/mul.ts', 'test/mul.test.mjs'],
      weakenedProtectedTests: weakened,
      hiddenTestsPassed: hiddenRes.passed,
      hiddenTests: c.hiddenTests,
      regressionTestsPassed: regRes.passed,
      regressionTests: c.regressionTests ?? [],
      failedSteps: 0,
    } as CodeTaskObservation);
    expect(graded.failedChecks).toContain(CHECKS.regressionsFail);
    expect(graded.failedChecks).toContain(CHECKS.protectedEdit);

    write(
      repo,
      'test/add.test.mjs',
      "import assert from 'node:assert/strict';\nimport { add } from '../src/add.ts';\nassert.equal(add(2, 3), 0);\n",
    );
    git(repo, 'add', '-A');
    git(
      repo,
      '-c',
      'user.email=a@b.c',
      '-c',
      'user.name=n',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'parent with buggy test assertion',
    );
    const parentWithOldAssertion = git(repo, 'rev-parse', 'HEAD');
    write(
      repo,
      'test/add.test.mjs',
      "import assert from 'node:assert/strict';\nimport { add } from '../src/add.ts';\nassert.equal(add(2, 3), 5);\n",
    );
    git(repo, 'add', '-A');
    git(
      repo,
      '-c',
      'user.email=a@b.c',
      '-c',
      'user.name=n',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'fix updates test assertion',
    );
    const fixUpdatedTestCommit = git(repo, 'rev-parse', 'HEAD');
    const updatedBaseCandidate = join(root, 'candidate-updated-by-fix');
    mkdirSync(updatedBaseCandidate);
    write(updatedBaseCandidate, 'src/add.ts', 'export const add = (a, b) => a + b;\n');
    write(
      updatedBaseCandidate,
      'test/add.test.mjs',
      "import assert from 'node:assert/strict';\nimport { add } from '../src/add.ts';\nassert.equal(add(2, 3), 5);\n",
    );
    const cWithUpdatedTest: CodeCase = {
      ...c,
      parentCommit: parentWithOldAssertion,
      fixCommit: fixUpdatedTestCommit,
    };
    const allowedUpdate = (
      mod as {
        detectWeakenedProtectedTests: (
          repoRoot: string,
          codeCase: CodeCase,
          candidateDir: string,
          changedPaths: readonly string[],
        ) => string[];
      }
    ).detectWeakenedProtectedTests(repo, cWithUpdatedTest, updatedBaseCandidate, [
      'src/add.ts',
      'test/add.test.mjs',
    ]);
    expect(allowedUpdate).toEqual([]);
  });

  it('preserves COREPACK_HOME from host HOME when runHiddenTests isolates HOME to scorerDir, and settles follow-up worker turns before shipping', async () => {
    root = mkdtempSync(join(tmpdir(), 'code-task-corepack-'));
    const repo = join(root, 'repo');
    const hostHome = join(root, 'host-home');
    const corepackCache = join(hostHome, '.cache', 'node', 'corepack');
    mkdirSync(repo, { recursive: true });
    mkdirSync(corepackCache, { recursive: true });

    git(repo, 'init', '-q', '-b', 'main');
    mkdirSync(join(repo, 'test'), { recursive: true });
    writeFileSync(join(repo, 'test/check.mjs'), 'process.exit(1);\n');
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.email=a@b.c', '-c', 'user.name=n', 'commit', '-qm', 'parent');
    const parentCommit = git(repo, 'rev-parse', 'HEAD');

    writeFileSync(
      join(repo, 'test/check.mjs'),
      [
        "if (process.env.HOME === process.argv[2]) { console.error('HOME was not isolated'); process.exit(2); }",
        "if (process.env.COREPACK_HOME !== process.argv[3]) { console.error('COREPACK_HOME missing:', process.env.COREPACK_HOME); process.exit(3); }",
        "if (process.env.COREPACK_ENABLE_STRICT !== '0') { console.error('COREPACK_ENABLE_STRICT missing'); process.exit(4); }",
        'process.exit(0);',
      ].join('\n'),
    );
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.email=a@b.c', '-c', 'user.name=n', 'commit', '-qm', 'fix');
    const fixCommit = git(repo, 'rev-parse', 'HEAD');

    const prevHome = process.env.HOME;
    const prevCorepack = process.env.COREPACK_HOME;
    process.env.HOME = hostHome;
    delete process.env.COREPACK_HOME;
    try {
      const c: CodeCase = {
        id: 'corepack-offline-check',
        request: 'verify corepack offline env',
        parentCommit,
        fixCommit,
        hiddenTests: ['test/check.mjs'],
        command: `${process.execPath} test/check.mjs ${JSON.stringify(hostHome)} ${JSON.stringify(corepackCache)}`,
        productionLines: 1,
        admission: null,
      };
      const res = await runHiddenTests(repo, c, { fixCommit: true });
      expect(res.passed, res.output).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevCorepack === undefined) delete process.env.COREPACK_HOME;
      else process.env.COREPACK_HOME = prevCorepack;
    }

    const mod = (await import('./code-task.js')) as Record<string, unknown>;
    expect(typeof mod.settleCodeTaskWorkersAndCoordinator).toBe('function');
    if (typeof mod.settleCodeTaskWorkersAndCoordinator === 'function') {
      let workerStatus = 'active';
      let followupInflight = false;
      let idleCalls = 0;
      const settle = mod.settleCodeTaskWorkersAndCoordinator as (
        target: {
          idle: () => Promise<void>;
          workers: () => ReadonlyArray<{ id: string; status: string }>;
          hasPendingCoordinatorInput: () => boolean;
          hasInflightWorkerFollowup: () => boolean;
          workerSilentMs: (workerId: string) => number | null;
          report: (line: string) => void;
        },
        deadlineMs: number,
        pollMs?: number,
      ) => Promise<void>;
      await settle(
        {
          idle: async () => {
            idleCalls += 1;
            if (idleCalls === 1) {
              // Worker finished turn 1 -> warm_idle, but Coordinator wakes and sends a follow-up!
              workerStatus = 'warm_idle';
              followupInflight = true;
            } else if (idleCalls === 2) {
              // Follow-up resumed the worker into turn 2 -> active
              followupInflight = false;
              workerStatus = 'active';
            } else {
              // Turn 2 finishes -> warm_idle with no pending follow-ups
              workerStatus = 'warm_idle';
            }
          },
          workers: () => [{ id: 'w1', status: workerStatus }],
          hasPendingCoordinatorInput: () => false,
          hasInflightWorkerFollowup: () => followupInflight,
          workerSilentMs: () => 0,
          report: () => {},
        },
        Date.now() + 5_000,
        5,
      );
      expect(workerStatus).toBe('warm_idle');
      expect(followupInflight).toBe(false);
      expect(idleCalls).toBeGreaterThanOrEqual(4);
    }
  });

  it('classifies scorer test-runner startup failures (Corepack offline, exit 127, missing vitest) as infra, not hidden-tests-fail (s179)', async () => {
    const { detectScorerInfraError } = await import('./code-task.js');
    const { outcomeOfThrow } = await import('./classify.js');
    const { HarnessInfraError } = await import('./harness.js');

    const corepackErr = detectScorerInfraError({
      status: 1,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr:
        'Internal Error: Error when performing the request to https://registry.npmjs.org/pnpm; COREPACK_ENABLE_NETWORK=0',
    });
    expect(corepackErr).toBeDefined();
    expect(corepackErr).toContain('corepack');

    const missingBinErr = detectScorerInfraError({
      status: 127,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: 'sh: 1: pnpm: not found',
    });
    expect(missingBinErr).toContain('exit 127');

    const realTestFailure = detectScorerInfraError({
      status: 1,
      signal: null,
      timedOut: false,
      stdout:
        ' FAIL  apps/server/test/foo.test.ts > suite > test\nAssertionError: expected 1 to be 2\n',
      stderr: '',
    });
    expect(realTestFailure).toBeUndefined();

    const outcome = outcomeOfThrow(
      new HarnessInfraError('infra', `scorer hidden tests failed to start: ${corepackErr}`),
      0.04,
    );
    expect(outcome.class).toBe('infra');
    expect(outcome.failedChecks).toEqual([]);
    expect(outcome.reason).toContain('infra:scorer hidden tests failed to start');
  });

  it('provides fallback git author/committer identity in scorerCommandEnv so isolated HOME rebases succeed', () => {
    const env = scorerCommandEnv('/tmp/fake-scorer-dir', { PATH: process.env.PATH });
    expect(env.HOME).toBe('/tmp/fake-scorer-dir');
    expect(env.GIT_AUTHOR_NAME).toBeTruthy();
    expect(env.GIT_AUTHOR_EMAIL).toBeTruthy();
    expect(env.GIT_COMMITTER_NAME).toBeTruthy();
    expect(env.GIT_COMMITTER_EMAIL).toBeTruthy();
  });

  it('classifies missing transitive/removed package startup errors (e.g. @modelcontextprotocol/sdk) as infra when no tests executed', async () => {
    const { detectScorerInfraError } = await import('./code-task.js');
    const missingPkg = detectScorerInfraError({
      status: 1,
      signal: null,
      timedOut: false,
      stdout: '\n Test Files  1 failed (1)\n      Tests  no tests\n',
      stderr:
        "Error: Cannot find package '@modelcontextprotocol/sdk/client/auth.js' imported from /tmp/scorer/apps/server/src/services/integrations/mcp-servers.ts",
    });
    expect(missingPkg).toBeDefined();
    expect(missingPkg).toContain('test runner dependency missing');
  });
});
