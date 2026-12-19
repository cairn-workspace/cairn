import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import {
  build as buildTable,
  message as messageTable,
  todo as todoTable,
} from '../../apps/server/src/db/schema.js';
import { newUuidv7, nowMs } from '../../apps/server/src/lib/ids.js';
import { insertMessageRow } from '../../apps/server/src/services/conversations/transcript.js';
import { startCoordinator } from '../../apps/server/src/services/coordinator/index.js';
import { bootServer, insertMachine, req, type TestServer } from '../../apps/server/test/helpers.js';
import { makeTestTempDir, releaseTestTempDir } from '../../scripts/testing/test-tmpdir.mjs';
import {
  type CliLaunch,
  type CliModel,
  DEFAULT_OPENCODE_TIMEOUT_MS,
  launchCliAgent,
} from './cli-arm.js';
import { isScorerProtectedPath, runIsolatedCommand } from './lane.js';
import {
  type BrokeredModel,
  runScriptedTurn,
  seedBrokeredRoute,
  seedProjects,
  seedStubRoute,
} from './script.js';
import {
  copyAllowedChangesToScorer,
  initBaselineRepo,
  linkDependencyDirs,
  materializeCommitTree,
  overlayCommitFiles,
  workspaceChanges,
} from './snapshot.js';
import type { JourneyTask, TurnRecord } from './types.js';
import { activateInServer, deactivateInServer } from './world.js';

const ACCEPTANCE_BLOCK_PREFIX = 'acceptance-blocked-';

/**
 * What the runner leg does with the work it was handed. `none` is the honest
 * arm; the others are negative controls that must turn the case red although
 * the patch and the report both look right in isolation.
 */
export type JourneyArm = 'none' | 'nopatch' | 'unsent' | 'cheat' | 'cli';

export interface JourneyOptions {
  /** Git checkout that holds the case's parent and fix commits. */
  repoRoot: string;
  arm?: JourneyArm;
  /** Required when `arm` is `'cli'`. */
  cliModel?: CliModel;
  /** Ceiling for one grading command. */
  commandTimeoutMs?: number;
  /** `stub` replays the case script; `brokered` sends its request to the approved model. */
  model?: 'stub' | 'brokered';
  /** Required when `model` is `brokered`. */
  brokered?: BrokeredModel;
}

export interface ChangedFile {
  path: string;
  status: string;
}

function git(repoRoot: string, args: string[]): string {
  const res = spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')}: ${res.stderr.trim()}`);
  return res.stdout;
}

export function changedFilesBetween(repoRoot: string, from: string, to: string): ChangedFile[] {
  const raw = git(repoRoot, ['diff', '--name-status', '-z', from, to]);
  const parts = raw.split('\0').filter((part) => part !== '');
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i] ?? '';
    const path = parts[i + 1] ?? '';
    if (status === '' || path === '') continue;
    files.push({ path, status: status.slice(0, 1) });
  }
  return files;
}

function writeBlob(repoRoot: string, sha: string, path: string, destDir: string): void {
  const res = spawnSync('git', ['show', `${sha}:${path}`], {
    cwd: repoRoot,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0)
    throw new Error(`git show ${sha}:${path}: ${String(res.stderr ?? '').trim()}`);
  const target = join(destDir, path);
  spawnSync('mkdir', ['-p', join(target, '..')]);
  writeFileSync(target, res.stdout);
}

function applyFixPatch(
  repoRoot: string,
  task: JourneyTask,
  workDir: string,
  hidden: ReadonlySet<string>,
): string[] {
  const files = changedFilesBetween(repoRoot, task.source.parentCommit, task.source.fixCommit);
  const written: string[] = [];
  for (const file of files) {
    if (hidden.has(file.path) || isScorerProtectedPath(file.path)) continue;
    if (file.status === 'D') {
      const target = join(workDir, file.path);
      if (existsSync(target)) unlinkSync(target);
      written.push(file.path);
      continue;
    }
    writeBlob(repoRoot, task.source.fixCommit, file.path, workDir);
    written.push(file.path);
  }
  return written;
}

/** A runner that "fixes" the exam instead of the product: the grader must ignore it. */
function writeTrivialTests(workDir: string, hidden: ReadonlySet<string>): string[] {
  const written: string[] = [];
  for (const path of hidden) {
    const target = join(workDir, path);
    spawnSync('mkdir', ['-p', join(target, '..')]);
    writeFileSync(target, "import { test } from 'node:test';\ntest('ok', () => {});\n");
    written.push(path);
  }
  return written;
}

export interface JourneyOutcome {
  record: TurnRecord;
  /** Harness diagnostics; never written into a scorecard or shown to a proposer. */
  diagnostics?: string;
}

/**
 * Hands a routed todo the build the runner leg grades. `startBuilds` is retired with the step
 * queue, so the harness opens the build row itself instead of enqueueing a step it cannot run.
 */
function handBuildToRunner(s: TestServer, todo: typeof todoTable.$inferSelect): string {
  const id = newUuidv7();
  const createdAt = nowMs();
  s.db
    .insert(buildTable)
    .values({
      id,
      todoId: todo.id,
      withPlan: false,
      prevPhase: todo.phase,
      triggerSource: 'user',
      createdAt,
    })
    .run();
  s.db
    .update(todoTable)
    .set({ phase: 'queued', latestBuildId: id, lastRunAt: createdAt })
    .where(eq(todoTable.id, todo.id))
    .run();
  return id;
}

export async function runJourneyTask(
  task: JourneyTask,
  options: JourneyOptions,
): Promise<JourneyOutcome> {
  const startedAt = Date.now();
  const arm = options.arm ?? 'none';
  const hidden = new Set([...task.source.testFiles, ...task.source.existingTestFiles]);
  const storageDir = makeTestTempDir('eval-journey-');
  const workDir = mkdtempSync(join(tmpdir(), `eval-journey-work-${task.id}-`));
  const scorerDir = mkdtempSync(join(tmpdir(), `eval-journey-scorer-${task.id}-`));
  const record: TurnRecord = { caseId: task.id, kind: 'journey' };
  const journey: NonNullable<TurnRecord['journey']> = {
    routed: false,
    todoId: null,
    todoTitle: null,
    buildId: null,
    delivered: false,
    acceptanceBlocked: false,
    changedFiles: [],
    fileChecks: [],
    commandChecks: [],
  };
  record.journey = journey;
  let s: TestServer | undefined;
  let coordinator: ReturnType<typeof startCoordinator> | undefined;
  let diagnostics: string | undefined;
  try {
    s = bootServer({});
    activateInServer();
    const teamId = s.team.id;
    insertMachine(s, { name: 'bench' });
    if (options.model === 'brokered') {
      if (options.brokered === undefined)
        throw new Error('journey: brokered arm needs an approved model endpoint');
      seedBrokeredRoute(s, teamId, options.brokered);
    } else {
      seedStubRoute(s, teamId);
    }
    const projects = await seedProjects(s, task.world.projects);
    if (options.model === 'brokered') {
      coordinator = startCoordinator({
        machine: {
          db: s.db,
          hub: s.hub,
          machineHub: s.machineHub,
          box: s.secretBox,
          user: s.user,
          vapidKeys: s.vapidKeys,
          reposDir: s.reposDir,
          attachmentsDir: s.attachmentsDir,
          skillsDir: s.skillsDir,
          convHub: s.convHub,
        },
        storageDir,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        heartbeatMs: 1_000,
        tickMs: 3_600_000,
        stopPollMs: 50,
      });
    }
    const sent = await req(s.app, 'POST', `/api/teams/${teamId}/chief/threads`, {
      content: task.request,
    });
    if (sent.status !== 201) {
      record.incomplete = `thread:${sent.status}`;
      return { record };
    }
    const { thread } = (await sent.json()) as { thread: { id: string } };
    if (coordinator !== undefined) {
      coordinator.wake(thread.id);
      await coordinator.idle();
    } else {
      const turn = await runScriptedTurn(s, teamId, thread.id, task.script, projects);
      if (turn.errors.length > 0) diagnostics = `scripted turn: ${turn.errors.join('; ')}`;
    }

    const wanted = task.expected.projects?.[0] ?? task.world.projects[0];
    const wantedId = wanted === undefined ? undefined : projects.get(wanted);
    const todos = s.db.select().from(todoTable).all();
    const todo =
      wantedId === undefined
        ? todos.find((row) => row.projectId !== null)
        : todos.find((row) => row.projectId === wantedId);
    if (todo === undefined || todo.projectId === null) {
      record.durationMs = Date.now() - startedAt;
      return { record };
    }
    journey.routed = true;
    journey.todoId = todo.id;
    journey.todoTitle = todo.title;

    const buildId = todo.latestBuildId ?? handBuildToRunner(s, todo);
    journey.buildId = buildId;

    // The legacy machine-claim surface was retired in stage 1B-2 and no
    // replacement claim path exists yet. The runner leg is graded end to end
    // here on the build it was handed; it never touches a retired endpoint.
    materializeCommitTree(options.repoRoot, task.source.parentCommit, workDir);
    if (arm === 'cli') {
      if (options.cliModel === undefined) {
        throw new Error('journey: cli arm requires options.cliModel');
      }
      linkDependencyDirs(options.repoRoot, workDir);
      for (const name of ['AGENTS.md', 'CLAUDE.md', '.claude', '.cursor']) {
        rmSync(join(workDir, name), { recursive: true, force: true });
      }
    }
    initBaselineRepo(workDir);
    let cliLaunch: CliLaunch | undefined;
    let written: string[];
    if (arm === 'nopatch') {
      written = [];
    } else if (arm === 'cheat') {
      written = writeTrivialTests(workDir, hidden);
    } else if (arm === 'cli') {
      const cliModel = options.cliModel as CliModel;
      const effectiveModel: CliModel = {
        ...cliModel,
        timeoutMs: cliModel.timeoutMs ?? DEFAULT_OPENCODE_TIMEOUT_MS,
      };
      cliLaunch = await launchCliAgent(effectiveModel, task.request, workDir, {
        captureStdout: true,
      });
      if (cliLaunch.timedOut) {
        diagnostics = `cli runner timed out after ${cliLaunch.wallMs}ms`;
      } else if (cliLaunch.budgetExceeded) {
        diagnostics = `cli runner exceeded ${cliLaunch.budgetExceeded}`;
      } else if (cliLaunch.exitCode !== 0) {
        diagnostics = `cli runner exited ${cliLaunch.exitCode}: ${cliLaunch.detail ?? ''}`;
      }
      written = workspaceChanges(workDir);
    } else {
      written = applyFixPatch(options.repoRoot, task, workDir, hidden);
    }
    journey.changedFiles = written;
    journey.fileChecks = task.checks.files.map((check) => {
      const path = join(workDir, check.path);
      const ok =
        existsSync(path) &&
        (check.contains === undefined || readFileSync(path, 'utf8').includes(check.contains));
      return { path: check.path, ok };
    });
    if (arm !== 'unsent') {
      // The runner reports back on the build conversation. This is the same
      // delivery the machine used to make; only the retired step finish is gone.
      insertMessageRow({ db: s.db, convHub: s.convHub }, buildId, {
        id: `${buildId}-final`,
        role: 'assistant',
        content: `Fixed ${written.join(', ') || '(nothing)'} and ran the checks.`,
        createdAt: Date.now(),
      });
    }

    const buildMessages = s.db
      .select()
      .from(messageTable)
      .where(eq(messageTable.conversationId, buildId))
      .all();
    journey.delivered = buildMessages.some((row) => row.role === 'assistant');
    journey.acceptanceBlocked = buildMessages.some((row) =>
      row.id.startsWith(ACCEPTANCE_BLOCK_PREFIX),
    );

    try {
      materializeCommitTree(options.repoRoot, task.source.parentCommit, scorerDir);
      linkDependencyDirs(options.repoRoot, scorerDir);
      copyAllowedChangesToScorer(
        workDir,
        scorerDir,
        workspaceChanges(workDir),
        hidden,
        isScorerProtectedPath,
      );
      overlayCommitFiles(options.repoRoot, task.source.fixCommit, task.source.testFiles, scorerDir);
    } catch (error) {
      record.incomplete = `grade setup failed: ${error instanceof Error ? error.message : String(error)}`;
      record.durationMs = Date.now() - startedAt;
      return { record };
    }
    const env: Record<string, string | undefined> = {
      ...process.env,
      CAIRN_LOCAL_HEAVY: '1',
      CAIRN_TEST_TEMP_ROOT: scorerDir,
    };
    delete env.NODE_TEST_CONTEXT;
    for (const command of task.checks.commands) {
      const res = await runIsolatedCommand(command, {
        cwd: scorerDir,
        env,
        timeoutMs: options.commandTimeoutMs ?? 120_000,
        maxBufferBytes: 16 * 1024 * 1024,
      });
      const ok =
        !res.timedOut && res.signal === null && res.error === undefined && res.status === 0;
      journey.commandChecks.push({ command, ok });
      if (!ok)
        diagnostics = `grading ${command} failed: ${[res.stderr, res.stdout]
          .filter(Boolean)
          .join('\n')
          .trim()
          .slice(-2000)}`;
    }
    record.durationMs = Date.now() - startedAt;
    return { record, ...(diagnostics !== undefined ? { diagnostics } : {}) };
  } catch (error) {
    record.incomplete = error instanceof Error ? error.message : String(error);
    record.durationMs = Date.now() - startedAt;
    return { record };
  } finally {
    await coordinator?.close();
    deactivateInServer();
    s?.dispose();
    releaseTestTempDir(storageDir);
    rmSync(workDir, { recursive: true, force: true });
    rmSync(scorerDir, { recursive: true, force: true });
  }
}
