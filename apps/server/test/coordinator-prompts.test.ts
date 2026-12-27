import {
  CHIEF_REMOTE_TOOLS,
  CHIEF_ROUTER_TOOLS,
  COORDINATOR_REMINDER_SILENCE,
  COORDINATOR_WORKSPACE_TOOLS,
  type TaskShip,
  type TodoRecord,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  build as buildTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { COORDINATOR_PROTOCOL_PROMPT } from '../src/prompts/coordinator.js';
import { coordinatorToolDefs } from '../src/services/coordinator/coordinator-tool-defs.js';
import { settleWakePrompt } from '../src/services/coordinator/prompts.js';
import { wakeFacts } from '../src/services/coordinator/service.js';
import { renderWakeState } from '../src/services/coordinator/wake-state.js';
import { bootServer } from './helpers.js';

function todo(over: Partial<Record<keyof TodoRecord, unknown>> = {}): TodoRecord {
  return {
    id: 't1',
    teamId: 'team-1',
    projectId: 'p1',
    title: '写一个登录页',
    spec: '',
    phase: 'confirm',
    phaseAt: 0,
    seqNum: 3,
    orderIndex: 0,
    latestBuildId: null,
    lastRunAt: null,
    hasChanges: false,
    hasPlan: false,
    sourceTodo: null,
    v: 1,
    createdBy: null,
    ownerId: 'u1',
    sourceBuildId: null,
    buildHistory: [],
    ...over,
  } as TodoRecord;
}

const describeTool = (name: string) =>
  [...CHIEF_REMOTE_TOOLS, ...CHIEF_ROUTER_TOOLS].find((tool) => tool.name === name)?.description ??
  '';

describe('wakeFacts text', () => {
  test('complete_todos accepts research without authorizing a code merge', () => {
    const description = CHIEF_REMOTE_TOOLS.find((t) => t.name === 'complete_todos')?.description;
    expect(description).toContain('Accept a delivered research report you own');
    expect(description).toContain('Successful code tasks finish themselves');
    expect(description).toContain('does not approve plans or authorize a merge');
  });

  test('settle distinguishes task completion from merging and failed restricts Coordinator planning', () => {
    const settle = wakeFacts('settle', todo({ phase: 'done' }), null);
    expect(settle).toContain('done alone does not mean a branch or PR is merged');
    expect(settle).not.toContain('confirm_builds');

    const failed = wakeFacts('failed', todo(), 'ENOENT: no such file');
    expect(failed).toContain('failed');
    expect(failed).toContain('inspect_task');
    expect(failed).toContain('steer_task');
    expect(failed).toContain('without deciding the implementation approach for the thread');
    expect(failed).not.toContain('或换做法');
    expect(failed).not.toContain('confirm_builds');

    const answerDesc = describeTool('answer_question');
    expect(answerDesc).toContain('only when the owner tells you in chat');
    expect(answerDesc).not.toContain(
      'recorded preferences, conversation history, or verified facts',
    );
  });
});

describe('Coordinator protocol prompt, plain words, and tool rules', () => {
  test('keeps tool rules with their tools', () => {
    for (const name of ['edit', 'write'] as const) {
      expect(COORDINATOR_WORKSPACE_TOOLS.find((t) => t.name === name)?.description).toContain(
        'use dispatch_task instead',
      );
    }
    expect(describeTool('docs')).toMatch(/grant that repository to the Cairn GitHub App/);
    const advertised = coordinatorToolDefs({}).map((tool) => tool.name);
    expect(advertised).not.toContain('show_diff');
    expect(advertised).not.toContain('show_chart');
    expect(describeTool('read_attachment')).toMatch(/on its own separate line/);
  });

  test('repo work goes to dispatch_task and the reply follows the user language without preamble', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('Repo/CI: `dispatch_task` in 1 turn');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('0 repo reads');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('User language, 1–3 lines, zero preamble');
    expect(COORDINATOR_REMINDER_SILENCE).toContain('in the language they wrote in');
  });

  test('forbids raw machine and runner names in the dispatch reply', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('Omit machine names on dispatch');
    for (const leak of ['IDs', 'raw hostnames', '*.local'])
      expect(COORDINATOR_PROTOCOL_PROMPT).toContain(leak);
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('a display name only if asked');
  });

  test('settleWakePrompt warns explicitly when hasChanges is false so Coordinator never claims a PR or commit', () => {
    const s = bootServer();
    s.db.insert(projectTable).values({ id: 'p1', teamId: s.team.id, name: 'auth-svc' }).run();
    s.db
      .insert(todoTable)
      .values({
        id: 't1',
        teamId: s.team.id,
        projectId: 'p1',
        title: '检查认证配置',
        phase: 'done',
        phaseAt: 1,
        seqNum: 1,
      })
      .run();
    s.db
      .insert(buildTable)
      .values({
        id: 'b-empty-1',
        todoId: 't1',
        withPlan: false,
        triggerSource: 'chief',
        createdAt: 1,
      })
      .run();
    const text = renderWakeState(
      s.db,
      settleWakePrompt(
        s.db,
        todo({ teamId: s.team.id, latestBuildId: 'b-empty-1', hasChanges: false }),
      ),
    );
    expect(text).toContain('no code branch changes, no commit or PR created');
    expect(text).toContain('do not claim code was modified, committed, or merged');
  });

  test('a finished task whose owner fixed the deliverable shape is relayed as that deliverable, with no wrapper line', () => {
    const settle = wakeFacts('settle', todo({ phase: 'done' }), null);
    expect(settle).toContain('must be only the deliverable itself');
    expect(settle).toContain('first character of your reply is their required first line');
    expect(settle).toContain('do not add a task link, preamble');
    expect(settle.indexOf('must be only the deliverable itself')).toBeLessThan(
      settle.indexOf('report like a teammate'),
    );
  });

  describe('settleWakePrompt delivery fact comes from the ship record', () => {
    const MAIN_SHA = 'a7ade612fd123b610f62d1a6f326f4d2909affe4';
    const BRANCH_SHA = '5ffd14fd86d5e16fe79164e13db9b277bac72c80';

    function settleText(over: {
      phase?: TodoRecord['phase'];
      hasChanges?: boolean;
      ship?: TaskShip | null;
    }) {
      const s = bootServer();
      s.db.insert(projectTable).values({ id: 'p1', teamId: s.team.id, name: 'auth-svc' }).run();
      s.db
        .insert(sessionTable)
        .values({
          id: 'b-1',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'pi',
          status: 'completed',
          epochCursors: {},
          ship: over.ship ?? null,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      s.db
        .insert(todoTable)
        .values({
          id: 't1',
          teamId: s.team.id,
          projectId: 'p1',
          title: '改登录',
          phase: over.phase ?? 'done',
          phaseAt: 1,
          seqNum: 1,
          latestBuildId: 'b-1',
          hasChanges: over.hasChanges ?? true,
        })
        .run();
      s.db
        .insert(buildTable)
        .values({ id: 'b-1', todoId: 't1', withPlan: false, triggerSource: 'chief', createdAt: 1 })
        .run();
      return renderWakeState(
        s.db,
        settleWakePrompt(s.db, todo({ teamId: s.team.id, latestBuildId: 'b-1' })),
      );
    }

    test('landed on main: says merged into main with the landed main SHA', () => {
      const text = settleText({
        ship: { state: 'shipped', target: 'main', headSha: MAIN_SHA, at: 1 },
      });
      expect(text).toContain('completed (done)');
      expect(text).toContain(`merged into main (${MAIN_SHA.slice(0, 12)})`);
      expect(text).not.toContain('no code branch changes');
    });

    test('commits only on a task branch: says unmerged on that branch, never no-code-change', () => {
      const text = settleText({
        ship: { state: 'shipped', target: 'cairn/task-b-1', headSha: BRANCH_SHA, at: 1 },
      });
      expect(text).toContain('not merged into main');
      expect(text).toContain(`branch cairn/task-b-1 (${BRANCH_SHA.slice(0, 12)})`);
      expect(text).not.toContain(', merged into main');
      expect(text).not.toContain('no code branch changes');
    });

    test('changed but never shipped: unmerged work branch, never no-code-change', () => {
      const text = settleText({ ship: null });
      expect(text).toContain('work branch cairn/task-b-1');
      expect(text).toContain('not yet merged into main');
      expect(text).not.toContain('no code branch changes');
    });

    test('headline states the todo real phase and never says 完成 for a stopped todo', () => {
      const text = settleText({
        phase: 'stopped',
        ship: { state: 'shipping', target: 'main', at: 1 },
      });
      expect(text).toContain('current phase is stopped, not done');
      expect(text).not.toContain('completed (done)');
      expect(text).toContain('merging into main, not finished yet');
    });

    test('no commits and no ship: genuinely no code change', () => {
      const text = settleText({ hasChanges: false, ship: null });
      expect(text).toContain('no code branch changes, no commit or PR created');
    });

    test('failed wake facts forbid appending trailing offer questions when reporting root cause', () => {
      const text = wakeFacts(
        'failed',
        todo({ title: 'Migrate orders index', phase: 'failed' }),
        'duplicate key idx_orders_uid',
      );
      expect(text).toContain('declarative sentence');
      expect(text).toContain('no polite follow-up question');
    });
  });
});
