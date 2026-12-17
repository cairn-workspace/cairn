import {
  CHIEF_REMOTE_TOOLS,
  CHIEF_REPLY_TOOLS,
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
import { settleWakePrompt } from '../src/services/chief/prompts.js';
import { renderWakeState } from '../src/services/chief/wake-state.js';
import { COORDINATOR_SYSTEM_PROMPT, wakeFacts } from '../src/services/chief.js';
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
  [...CHIEF_REMOTE_TOOLS, ...CHIEF_ROUTER_TOOLS, ...CHIEF_REPLY_TOOLS].find(
    (tool) => tool.name === name,
  )?.description ?? '';

describe('wakeFacts gate text', () => {
  test('confirm gate parks for a person and carries no auto-confirm instruction', () => {
    const text = wakeFacts('gate', todo({ phase: 'confirm' }), null);
    expect(text).toContain('停驻在 confirm 关口，等人处理');
    expect(text).toContain('不要自己放行');
    expect(text).not.toContain('自动确认规则');
    expect(text).not.toContain('confirm_builds');
  });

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

describe('Coordinator core prompt, plain words, reply shape, and experiment policy', () => {
  test('stays within 3,000 characters and keeps tool rules with their tools', () => {
    expect(COORDINATOR_SYSTEM_PROMPT.length).toBeLessThanOrEqual(3_000);
    expect(COORDINATOR_SYSTEM_PROMPT).toContain('browser_navigate');
    expect(COORDINATOR_SYSTEM_PROMPT).toMatch(/explain why/i);
    expect(COORDINATOR_SYSTEM_PROMPT).not.toMatch(
      /receipt line|quick_replies|show_chart|cancelCallId/,
    );
    expect(COORDINATOR_SYSTEM_PROMPT).toContain('non-repo work');
    expect(COORDINATOR_SYSTEM_PROMPT).toContain('Any change that lands in a project repository');
    expect(COORDINATOR_SYSTEM_PROMPT).not.toContain('typo, one-file edit');
    expect(COORDINATOR_SYSTEM_PROMPT).not.toContain('over about 30 s');
    for (const name of ['edit', 'write'] as const) {
      expect(COORDINATOR_WORKSPACE_TOOLS.find((t) => t.name === name)?.description).toContain(
        'use dispatch_task instead',
      );
    }
    expect(describeTool('suggest_replies')).toMatch(/never before answering/);
    expect(describeTool('docs')).toMatch(/grant that repository to the Cairn GitHub App/);
    expect(describeTool('show_diff')).toMatch(/not call it just to deliver a file/);
    expect(describeTool('attachment')).toMatch(/on its own separate line/);
  });

  test('a project the user names gets the work, and every consecutive message is answered', () => {
    const work = COORDINATOR_SYSTEM_PROMPT.slice(
      COORDINATOR_SYSTEM_PROMPT.indexOf('<work>'),
      COORDINATOR_SYSTEM_PROMPT.indexOf('</work>'),
    );
    expect(work).toMatch(/places in a named project goes to dispatch_task there, even a lookup/);
    const interjections = COORDINATOR_SYSTEM_PROMPT.slice(
      COORDINATOR_SYSTEM_PROMPT.indexOf('<interjections>'),
      COORDINATOR_SYSTEM_PROMPT.indexOf('</interjections>'),
    );
    expect(interjections).toMatch(/Answer each user message/);
    expect(interjections).toMatch(/explicitly corrects or replaces/);
    const truth = COORDINATOR_SYSTEM_PROMPT.slice(
      COORDINATOR_SYSTEM_PROMPT.indexOf('<truth>'),
      COORDINATOR_SYSTEM_PROMPT.indexOf('</truth>'),
    );
    expect(truth).toMatch(/Never claim a tool failed unless its result says so/);
    expect(COORDINATOR_SYSTEM_PROMPT).not.toMatch(/Only top tools load/);
  });

  test("every line the Coordinator writes, narration included, follows the user's language", () => {
    expect(COORDINATOR_SYSTEM_PROMPT).toMatch(
      /Write every line in the language of the user's latest message/,
    );
    expect(COORDINATOR_SYSTEM_PROMPT).toMatch(/Before the first tool call, say in one plain line/);
    expect(COORDINATOR_SYSTEM_PROMPT).not.toContain("I'll look into it");
    expect(COORDINATOR_REMINDER_SILENCE).toContain('in the language they wrote in');
  });

  test('forbids task numbers, tool names, internal mechanics, and raw machine/runner names in coordinator prompt', () => {
    expect(COORDINATOR_SYSTEM_PROMPT.length).toBeLessThanOrEqual(3_000);
    expect(COORDINATOR_SYSTEM_PROMPT).toMatch(/never write a task number such as #142/);
    for (const word of ['a tool name', 'helpers', 'sub-agents', 'checkpoints', 'sessions'])
      expect(COORDINATOR_SYSTEM_PROMPT).toContain(word);
    const talking = COORDINATOR_SYSTEM_PROMPT.slice(
      COORDINATOR_SYSTEM_PROMPT.indexOf('<talking>'),
      COORDINATOR_SYSTEM_PROMPT.indexOf('</talking>'),
    );
    expect(talking).toMatch(/runner IDs/i);
    expect(talking).toContain('verify-mac-*');
    expect(talking).toContain('.local');
    expect(talking).toContain('tw-dev');
    expect(talking).toMatch(/omit machine names in normal dispatch replies/i);
    expect(talking).toMatch(
      /clean display name \(e\.g\. Mac mini\) only when the user explicitly asked/i,
    );
  });

  test('talking block asks for a short spoken answer first while keeping structured forms available', () => {
    const talking = COORDINATOR_SYSTEM_PROMPT.slice(
      COORDINATOR_SYSTEM_PROMPT.indexOf('<talking>'),
      COORDINATOR_SYSTEM_PROMPT.indexOf('</talking>'),
    );
    expect(talking).toMatch(/Answer first, in one to three short sentences, like a person talking/);
    expect(talking).toMatch(/Refer to a task by the link its tool result gives/);
    expect(talking).toMatch(/never restate what is on screen/);
    expect(talking).toMatch(
      /a list, table, code block or diagram only when the content has that shape/,
    );
  });

  test('asking block gates clarify and withPlan by impact and reversibility within 3,000 chars', () => {
    expect(COORDINATOR_SYSTEM_PROMPT.length).toBeLessThanOrEqual(3_000);
    const asking = COORDINATOR_SYSTEM_PROMPT.slice(
      COORDINATOR_SYSTEM_PROMPT.indexOf('<asking>'),
      COORDINATOR_SYSTEM_PROMPT.indexOf('</asking>'),
    );
    expect(asking).toMatch(/impact/i);
    expect(asking).toMatch(/reversib/i);
    expect(asking).toMatch(/high-impact/i);
    expect(asking).toMatch(/plan/i);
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
  });
});
