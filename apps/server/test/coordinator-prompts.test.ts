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
    expect(settle).toContain('done 本身不代表分支或 PR 已合并');
    expect(settle).not.toContain('confirm_builds');

    const failed = wakeFacts('failed', todo(), 'ENOENT: no such file');
    expect(failed).toContain('运行失败');
    expect(failed).toContain('inspect_task');
    expect(failed).toContain('steer_task');
    expect(failed).toContain('不要替线程拍板实现方案');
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
    for (const leak of ['IDs', 'verify-mac-*', '*.local', 'tw-dev'])
      expect(COORDINATOR_PROTOCOL_PROMPT).toContain(leak);
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('Mac mini only if asked');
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
    expect(text).toContain('无代码分支改动，未生成提交或 PR');
    expect(text).toContain('不要声称已修改代码、已提交或已合并');
  });

  test('a finished task whose owner fixed the deliverable shape is relayed as that deliverable, with no wrapper line', () => {
    const settle = wakeFacts('settle', todo({ phase: 'done' }), null);
    expect(settle).toContain('回复就只是交付物本身');
    expect(settle).toContain('第一个字符就是他规定的第一行');
    expect(settle).toContain('不加任务链接、前言');
    expect(settle.indexOf('回复就只是交付物本身')).toBeLessThan(settle.indexOf('像同事口头汇报'));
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
      expect(text).toContain('已完成（done）');
      expect(text).toContain(`已合并到 main (${MAIN_SHA.slice(0, 12)})`);
      expect(text).not.toContain('无代码分支改动');
    });

    test('commits only on a task branch: says unmerged on that branch, never no-code-change', () => {
      const text = settleText({
        ship: { state: 'shipped', target: 'cairn/task-b-1', headSha: BRANCH_SHA, at: 1 },
      });
      expect(text).toContain('未合并到 main');
      expect(text).toContain(`分支 cairn/task-b-1 (${BRANCH_SHA.slice(0, 12)})`);
      expect(text).not.toContain('已合并到 main');
      expect(text).not.toContain('无代码分支改动');
    });

    test('changed but never shipped: unmerged work branch, never no-code-change', () => {
      const text = settleText({ ship: null });
      expect(text).toContain('工作分支 cairn/task-b-1');
      expect(text).toContain('尚未合并到 main');
      expect(text).not.toContain('无代码分支改动');
    });

    test('headline states the todo real phase and never says 完成 for a stopped todo', () => {
      const text = settleText({
        phase: 'stopped',
        ship: { state: 'shipping', target: 'main', at: 1 },
      });
      expect(text).toContain('当前状态是 stopped，不是 done');
      expect(text).not.toContain('已完成（done）');
      expect(text).toContain('正在合并到 main，尚未完成');
    });

    test('no commits and no ship: genuinely no code change', () => {
      const text = settleText({ hasChanges: false, ship: null });
      expect(text).toContain('无代码分支改动，未生成提交或 PR');
    });

    test('failed wake facts forbid appending trailing offer questions when reporting root cause', () => {
      const text = wakeFacts(
        'failed',
        todo({ title: 'Migrate orders index', phase: 'failed' }),
        'duplicate key idx_orders_uid',
      );
      expect(text).toContain('陈述句');
      expect(text).toContain('不要在结尾追问');
    });
  });
});
