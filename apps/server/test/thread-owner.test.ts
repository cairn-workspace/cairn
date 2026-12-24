import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Phase, TodoOwner } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test, vi } from 'vitest';
import {
  build as buildTable,
  project as projectTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { askWorkerQuestion } from '../src/services/oar/worker-questions.js';
import type { BuildDeps } from '../src/services/tasks/builds.js';
import { listNeedsYou } from '../src/services/tasks/needs-you.js';
import { getTodo, setTodoArchived } from '../src/services/tasks/todos.js';
import { registerChiefHarness } from './chief-harness.js';
import { bootServer, seedTaskModel, type TestServer } from './helpers.js';

registerChiefHarness();

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const dispose of disposables) dispose();
});

type Failure = 'owed-retry' | 'repeated' | 'parked';

interface World {
  s: TestServer;
  deps: BuildDeps;
  projectId: string;
  todoId: string;
  buildId: string;
  stepRow: { id: string; buildId: string; status: 'claimed' };
}

function openWorld(
  opts: {
    phase?: Phase;
    output?: 'code' | 'info';
    failure?: Failure;
    prNumber?: number;
    repo?: 'github' | 'local' | 'hosted';
    hasChanges?: boolean;
  } = {},
): World {
  const s = bootServer();
  disposables.push(() => s.dispose());
  seedTaskModel(s);
  const suffix = newRecordId(8);
  const projectId = `proj-${suffix}`;
  const todoId = `todo-${suffix}`;
  const buildId = newUuidv7();
  s.db
    .insert(projectTable)
    .values({
      id: projectId,
      name: `owner-${suffix}`,
      teamId: s.team.id,
      autonomy: {},
      ...(opts.prNumber !== undefined || opts.repo === 'github'
        ? { repoKind: 'github', githubRepo: 'acme/app' }
        : {}),
      ...(opts.repo === 'local' ? { repoKind: 'local', localPath: '/srv/app' } : {}),
      ...(opts.repo === 'hosted' ? { repoKind: 'hosted', repoName: 'app' } : {}),
    })
    .run();
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: `Task ${suffix}`,
      spec: 'Do the work.',
      phase: opts.phase ?? 'building',
      phaseAt: nowMs(),
      seqNum: 1,
      latestBuildId: buildId,
      output: opts.output ?? 'code',
      hasChanges: opts.hasChanges ?? false,
    })
    .run();
  const failure = opts.failure ?? 'owed-retry';
  const parked =
    failure === 'parked'
      ? {
          retryParkReason: 'auth' as const,
          errorMessage: 'Task parked: authentication failed. Open the task to see the error.',
        }
      : failure === 'repeated'
        ? { retryAttempt: 20, errorMessage: 'boom' }
        : {};
  s.db
    .insert(buildTable)
    .values({
      id: buildId,
      todoId,
      withPlan: false,
      prevPhase: failure === 'repeated' || failure === 'parked' ? 'failed' : 'todo',
      triggerSource: 'user',
      createdAt: nowMs() - 60_000,
      errorMessage: opts.phase === 'failed' && failure !== 'parked' ? 'boom' : null,
      ...parked,
      prNumber: opts.prNumber ?? null,
    })
    .run();
  const deps: BuildDeps = { ...s.svc, reposDir: s.reposDir, box: s.secretBox };
  return {
    s,
    deps,
    projectId,
    todoId,
    buildId,
    stepRow: { id: newRecordId(), buildId, status: 'claimed' },
  };
}

async function ask(w: World, requestId: string): Promise<void> {
  await askWorkerQuestion(
    w.deps,
    w.stepRow,
    {
      requestId,
      questions: [
        {
          header: 'Scope',
          question: `Which scope for ${requestId}?`,
          options: [{ label: 'Small' }, { label: 'Large' }],
        },
      ],
    },
    { holdMs: 0 },
  );
}

function ownerNow(w: World): TodoOwner | undefined {
  return getTodo(w.deps, w.todoId)?.owner;
}

describe('ownerOf (#3512)', () => {
  const cases: {
    name: string;
    phase: Phase;
    output?: 'code' | 'info';
    failure?: Failure;
    question?: boolean;
    prNumber?: number;
    repo?: 'github' | 'local' | 'hosted';
    hasChanges?: boolean;
    archived?: boolean;
    owner: TodoOwner;
  }[] = [
    { name: 'todo', phase: 'todo', owner: null },
    { name: 'planning', phase: 'planning', owner: null },
    { name: 'building', phase: 'building', owner: null },
    { name: 'done', phase: 'done', owner: null },
    { name: 'closed', phase: 'closed', owner: null },
    { name: 'confirm', phase: 'confirm', owner: 'owner' },
    { name: 'archived confirm', phase: 'confirm', archived: true, owner: null },
    { name: 'failure owed a retry', phase: 'failed', failure: 'owed-retry', owner: null },
    {
      name: 'transient failure awaiting automatic retry',
      phase: 'failed',
      failure: 'repeated',
      owner: null,
    },
    { name: 'parked failure', phase: 'failed', failure: 'parked', owner: 'coordinator' },
    { name: 'question while building', phase: 'building', question: true, owner: 'owner' },
    { name: 'question while planning', phase: 'planning', question: true, owner: 'owner' },
  ];

  test.each(cases)('$name -> $owner', async (c) => {
    const w = openWorld({
      phase: c.question ? 'building' : c.phase,
      ...(c.output !== undefined ? { output: c.output } : {}),
      ...(c.failure !== undefined ? { failure: c.failure } : {}),
      ...(c.prNumber !== undefined ? { prNumber: c.prNumber } : {}),
      ...(c.repo !== undefined ? { repo: c.repo } : {}),
      ...(c.hasChanges !== undefined ? { hasChanges: c.hasChanges } : {}),
    });
    if (c.question) {
      await ask(w, 'ask-0000000a');
      if (c.phase !== 'building') {
        w.s.db.update(todoTable).set({ phase: c.phase }).where(eq(todoTable.id, w.todoId)).run();
      }
    }
    if (c.archived) setTodoArchived(w.deps, w.todoId, true);
    const record = getTodo(w.deps, w.todoId);
    expect(record?.owner).toBe(c.owner);
  });
});

describe('pending questions and the inbox read ownerOf (#3512)', () => {
  test('a question the worker is still long-polling is owner-owned before the phase flips', async () => {
    const w = openWorld({ phase: 'building' });
    const polling = askWorkerQuestion(
      w.deps,
      w.stepRow,
      {
        requestId: 'ask-0000000e',
        questions: [{ header: 'Scope', question: 'Which scope?', options: [{ label: 'Small' }] }],
      },
      { holdMs: 1_500 },
    );
    await vi.waitFor(() => expect(ownerNow(w)).toBe('owner'));
    expect(getTodo(w.deps, w.todoId)?.phase).toBe('building');
    await polling;
  });

  test('/api/needs-you takes each reason from ownerOf, not from the phase', async () => {
    const confirm = openWorld({ phase: 'confirm' });
    const asking = openWorld({ phase: 'building' });
    await ask(asking, 'ask-0000000f');
    asking.s.db
      .update(todoTable)
      .set({ phase: 'needs_input' })
      .where(eq(todoTable.id, asking.todoId))
      .run();
    const reasons = [confirm, asking].map((w) =>
      listNeedsYou(w.deps, w.s.team.id).current.map((entry) => [entry.todo.owner, entry.reason]),
    );
    expect(reasons).toEqual([[['owner', 'confirm']], [['owner', 'question']]]);
  });
});

describe('ownership is derived in one place (#3512)', () => {
  const root = join(import.meta.dirname, '../src');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
    });
  const OWNERSHIP_DERIVATIONS: { pattern: RegExp; home: string }[] = [
    { pattern: /\bfailureAwaitsAutomaticRetry\(/, home: 'services/system/owner.ts' },
    { pattern: /\benqueueOwnershipWake\(/, home: 'services/system/owner.ts' },
    { pattern: /\bnotifyOwnership\(/, home: 'services/system/owner.ts' },
  ];

  test('no server file outside owner.ts derives ownership or sends ownership wakes', () => {
    const offenders = files(root).flatMap((path) => {
      const rel = relative(root, path);
      if (rel.startsWith('legacy/')) return [];
      return readFileSync(path, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          OWNERSHIP_DERIVATIONS.some(
            ({ pattern, home }) =>
              rel !== home && pattern.test(line) && !/^export function /.test(line),
          )
            ? [`${rel}:${index + 1}: ${line.trim()}`]
            : [],
        );
    });
    expect(offenders).toEqual([]);
  });
});
