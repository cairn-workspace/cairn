import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefThread,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { compactionStateBlock } from '../src/services/conversations/compaction-state.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import {
  normalizeCoordinatorTaskLinks,
  normalizeTeamCoordinatorTaskLinks,
} from '../src/services/coordinator/coordinator-task-links.js';
import { describeDispatchOutcome } from '../src/services/coordinator/coordinator-tool-summary.js';
import { COORDINATOR_PROTOCOL_PROMPT } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { DEFAULT_COORDINATOR_REANCHOR_NOTE } from '../src/services/coordinator/prompt-split.js';
import { taskLink } from '../src/services/coordinator/service.js';
import { ensureResearchProject } from '../src/services/projects/projects.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const THREAD_ID = 'chief-thread-task-links';

function seedThread(s: TestServer): { chiefId: string } {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: THREAD_ID,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
  return { chiefId: chiefRow.id };
}

describe('Coordinator task reference contract', () => {
  test('protocol, re-anchor, and dispatch reminder mandate [title](todo:<id>) links', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT.length).toBeLessThan(800);
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('[title](todo:<id>)');
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/never plain/i);

    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toContain('[title](todo:<id>)');
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toMatch(/never/i);

    const outcome = describeDispatchOutcome({ status: 'opening' });
    expect(outcome.note).toContain('[title](todo:<id>)');
  });

  test('taskLink collapses newlines, escapes brackets, and falls back on blank titles', () => {
    expect(taskLink('t1', '修复 [UI]\n溢出')).toBe('[修复 \\[UI\\] 溢出](todo:t1)');
    expect(taskLink('t2', '   \n  ')).toBe('[任务](todo:t2)');
  });

  test('all Coordinator task MCP tools return canonical [title](todo:<id>) links', async () => {
    const s = bootServer({ authToken: 'owner-token-task-links' });
    disposables.push(() => s.dispose());
    seedThread(s);
    const machineId = insertMachine(s, { name: 'links-box' });
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    disposables.push(release);

    const dispatched = (await testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId: THREAD_ID,
      sessionId: 'coord-session-links',
    }).invoke({
      title: 'UI 重设计 2',
      prompt: 'Check layout',
      machineId,
    })) as { todoId: string; title: string; link?: string; workerSessionId: string };
    const expectedLink = taskLink(dispatched.todoId, 'UI 重设计 2');
    expect(dispatched.link).toBe(expectedLink);

    const parked = (await testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId: THREAD_ID,
      sessionId: 'coord-session-links',
    }).invoke({
      title: '稍后再做',
      prompt: 'Save for later',
      start: false,
    })) as { todoId: string; link?: string; summary: string };
    expect(parked.link).toBe(taskLink(parked.todoId, '稍后再做'));
    expect(parked.summary).toContain(taskLink(parked.todoId, '稍后再做'));

    const listed = (await testCoordinatorMcpTool(s, 'list_tasks', {
      threadId: THREAD_ID,
      sessionId: 'coord-session-links',
    }).invoke({})) as { tasks: Array<{ todoId: string; link?: string }> };
    expect(listed.tasks.find((item) => item.todoId === dispatched.todoId)?.link).toBe(expectedLink);
    expect(listed.tasks.find((item) => item.todoId === parked.todoId)?.link).toBe(
      taskLink(parked.todoId, '稍后再做'),
    );

    const inspectedDispatched = (await testCoordinatorMcpTool(s, 'inspect_task', {
      threadId: THREAD_ID,
      sessionId: 'coord-session-links',
    }).invoke({ sessionId: dispatched.workerSessionId })) as {
      todoId?: string;
      title?: string;
      link?: string;
    };
    expect(inspectedDispatched.todoId).toBe(dispatched.todoId);
    expect(inspectedDispatched.title).toBe('UI 重设计 2');
    expect(inspectedDispatched.link).toBe(expectedLink);

    const inspectedParked = (await testCoordinatorMcpTool(s, 'inspect_task', {
      threadId: THREAD_ID,
      sessionId: 'coord-session-links',
    }).invoke({ todoId: parked.todoId })) as {
      summary: string;
      task: { todoId: string; link?: string };
    };
    expect(inspectedParked.task.link).toBe(taskLink(parked.todoId, '稍后再做'));
    expect(inspectedParked.summary).toContain(taskLink(parked.todoId, '稍后再做'));

    const steered = (await testCoordinatorMcpTool(s, 'steer_task', {
      threadId: THREAD_ID,
      sessionId: 'coord-session-links',
    }).invoke({ sessionId: dispatched.workerSessionId, text: 'Keep going' })) as {
      todoId?: string;
      title?: string;
      link?: string;
    };
    expect(steered.todoId).toBe(dispatched.todoId);
    expect(steered.title).toBe('UI 重设计 2');
    expect(steered.link).toBe(expectedLink);

    const stopped = (await testCoordinatorMcpTool(s, 'stop_task', {
      threadId: THREAD_ID,
      sessionId: 'coord-session-links',
    }).invoke({ sessionId: dispatched.workerSessionId })) as {
      todoId?: string;
      title?: string;
      link?: string;
    };
    expect(stopped.todoId).toBe(dispatched.todoId);
    expect(stopped.title).toBe('UI 重设计 2');
    expect(stopped.link).toBe(expectedLink);

    const archived = (await testCoordinatorMcpTool(s, 'archive_todos', {
      threadId: THREAD_ID,
      sessionId: 'coord-session-links',
    }).invoke({ todoIds: [parked.todoId] })) as {
      archived: Array<{ id: string; title: string; link?: string }>;
    };
    expect(archived.archived[0]?.link).toBe(taskLink(parked.todoId, '稍后再做'));

    const unarchived = (await testCoordinatorMcpTool(s, 'unarchive_todos', {
      threadId: THREAD_ID,
      sessionId: 'coord-session-links',
    }).invoke({ todoIds: [parked.todoId] })) as {
      unarchived: Array<{ id: string; title: string; link?: string }>;
    };
    expect(unarchived.unarchived[0]?.link).toBe(taskLink(parked.todoId, '稍后再做'));
  });

  test('compactionStateBlock preserves [title](todo:<id>) links for running tasks and watches', () => {
    const s = bootServer({ authToken: 'owner-token-compaction-links' });
    disposables.push(() => s.dispose());
    const { chiefId } = seedThread(s);
    const proj = ensureResearchProject(s.db, s.team.id);
    const now = Date.now();
    s.db
      .insert(sessionTable)
      .values({
        id: 'sess-compact-1',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-compact-1',
        teamId: s.team.id,
        projectId: proj.id,
        seqNum: 1,
        title: '修复 HTML 溢出',
        spec: 'fix',
        phase: 'building',
        phaseAt: now,
        latestBuildId: 'sess-compact-1',
        v: 1,
      })
      .run();
    s.db
      .update(chief)
      .set({
        watches: [
          {
            todoId: 'todo-compact-1',
            projectId: proj.id,
            seqNum: 1,
            title: '修复 HTML 溢出',
            projectName: proj.name,
            phase: 'building',
            reason: 'watch',
            createdAt: now,
            threadId: THREAD_ID,
            threadTitle: 'Coordinator',
          },
        ],
      })
      .where(eq(chief.id, chiefId))
      .run();

    const block = compactionStateBlock(s.db, { teamId: s.team.id, threadId: THREAD_ID });
    expect(block).toContain('[修复 HTML 溢出](todo:todo-compact-1)');
    expect(block).not.toContain('"修复 HTML 溢出"');
  });
});

describe('normalizeCoordinatorTaskLinks', () => {
  const candidates = [
    { id: 't-ui2', title: 'UI 重设计 2', projectId: 'p1' },
    { id: 't-html', title: '修复 HTML 溢出', projectId: 'p1' },
    { id: 't-login', title: 'Fix login crash', projectId: 'p1' },
    { id: 't-short', title: '测试', projectId: 'p1' },
    { id: 't-ascii-short', title: 'login', projectId: 'p1' },
  ];

  test('upgrades quoted, bolded, and distinctive bare task titles to [title](todo:<id>)', () => {
    expect(
      normalizeCoordinatorTaskLinks(
        '这个「UI 重设计 2」还没合并，**修复 HTML 溢出**已经修完。',
        candidates,
      ),
    ).toBe('这个[UI 重设计 2](todo:t-ui2)还没合并，[修复 HTML 溢出](todo:t-html)已经修完。');

    expect(
      normalizeCoordinatorTaskLinks(
        'UI 重设计 2 和 Fix login crash 都在运行，**「UI 重设计 2」**尚未合并。',
        candidates,
      ),
    ).toBe(
      '[UI 重设计 2](todo:t-ui2) 和 [Fix login crash](todo:t-login) 都在运行，[UI 重设计 2](todo:t-ui2)尚未合并。',
    );
  });

  test('repairs scheme-omitted [label](<todoId>) links without touching valid links', () => {
    expect(
      normalizeCoordinatorTaskLinks(
        '看 [UI 重设计 2](t-ui2) 和已有的 [修复 HTML 溢出](todo:t-html)。',
        candidates,
      ),
    ).toBe('看 [UI 重设计 2](todo:t-ui2) 和已有的 [修复 HTML 溢出](todo:t-html)。');
  });

  test('never rewrites inside code fences, inline code, links, attachments, URLs, or HTML tags', () => {
    const raw = [
      '保留 `[UI 重设计 2]` 与 `UI 重设计 2`。',
      '![UI 重设计 2](attachment:abc/shot.png)',
      '[UI 重设计 2](https://example.com/UI%20重设计%202)',
      'https://example.com/Fix-login-crash',
      '<Badge label="UI 重设计 2" />',
      '```md',
      'UI 重设计 2',
      '「修复 HTML 溢出」',
      '```',
    ].join('\n');
    expect(normalizeCoordinatorTaskLinks(raw, candidates)).toBe(raw);
  });

  test('handles CJK punctuation after bare URLs, unclosed backticks, inline triple-backtick spans, and math comparisons', () => {
    expect(
      normalizeCoordinatorTaskLinks(
        '预览地址：https://example.com，任务「UI 重设计 2」已完成。',
        candidates,
      ),
    ).toBe('预览地址：https://example.com，任务[UI 重设计 2](todo:t-ui2)已完成。');

    expect(
      normalizeCoordinatorTaskLinks('用 `` 表示空，然后检查 `UI 重设计 2`。', candidates),
    ).toBe('用 `` 表示空，然后检查 `UI 重设计 2`。');

    expect(normalizeCoordinatorTaskLinks('```foo```\n请查看 修复 HTML 溢出。', candidates)).toBe(
      '```foo```\n请查看 [修复 HTML 溢出](todo:t-html)。',
    );

    expect(normalizeCoordinatorTaskLinks('如果 a<b 且 UI 重设计 2 且 c>d。', candidates)).toBe(
      '如果 a<b 且 [UI 重设计 2](todo:t-ui2) 且 c>d。',
    );
  });

  test('avoids false positives on short bare words, mid-word ASCII substrings, and ambiguous titles', () => {
    expect(
      normalizeCoordinatorTaskLinks(
        '先跑一下测试，再检查 relogin 和 Fix login crash-test。',
        candidates,
      ),
    ).toBe('先跑一下测试，再检查 relogin 和 Fix login crash-test。');

    expect(normalizeCoordinatorTaskLinks('正在跑「测试」这个任务。', candidates)).toBe(
      '正在跑[测试](todo:t-short)这个任务。',
    );

    const ambiguous = [
      { id: 't-a', title: 'UI 重设计 2', projectId: 'p1' },
      { id: 't-b', title: 'UI 重设计 2', projectId: 'p1' },
    ];
    expect(normalizeCoordinatorTaskLinks('UI 重设计 2 还没合并。', ambiguous)).toBe(
      'UI 重设计 2 还没合并。',
    );

    const activeVsArchived = [
      { id: 't-old', title: 'UI 重设计 2', archived: true, projectId: 'p1' },
      { id: 't-live', title: 'UI 重设计 2', archived: false, projectId: 'p1' },
    ];
    expect(normalizeCoordinatorTaskLinks('UI 重设计 2 还没合并。', activeVsArchived)).toBe(
      '[UI 重设计 2](todo:t-live) 还没合并。',
    );
  });

  test('normalizeTeamCoordinatorTaskLinks loads team todos from DB and normalizes replies', () => {
    const s = bootServer({ authToken: 'owner-token-db-norm' });
    disposables.push(() => s.dispose());
    const proj = ensureResearchProject(s.db, s.team.id);
    const now = Date.now();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-ui-redesign-2',
        teamId: s.team.id,
        projectId: proj.id,
        seqNum: 1,
        title: 'UI 重设计 2',
        spec: 'redesign',
        phase: 'done',
        phaseAt: now,
        v: 1,
      })
      .run();

    expect(
      normalizeTeamCoordinatorTaskLinks(
        s.db,
        s.team.id,
        '这个 UI 重设计 2 目前还没有合并。',
        proj.id,
      ),
    ).toBe('这个 [UI 重设计 2](todo:todo-ui-redesign-2) 目前还没有合并。');
  });

  test('upgrades bare todo:<id> in prose while skipping inline code, fenced blocks, custom links, and adjacent schemes', () => {
    expect(
      normalizeCoordinatorTaskLinks(
        '主修复已由 todo:t-ui2 同步排查，注意与 todo:t-html。',
        candidates,
      ),
    ).toBe('主修复已由 [UI 重设计 2](todo:t-ui2) 同步排查，注意与 [修复 HTML 溢出](todo:t-html)。');

    const preserved = [
      '代码 `todo:t-ui2`、非任务 todos:t-ui2、前缀 my-todo:t-ui2、未知 todo:unknown-id 与 [自定义](todo:t-ui2) 保持原样。',
      '```ts',
      'const ref = "todo:t-ui2";',
      '```',
    ].join('\n');
    expect(normalizeCoordinatorTaskLinks(preserved, candidates)).toBe(preserved);
  });
  test('escapes all regex metacharacters in task titles and reuses shared escapeRegExp', () => {
    const specialCandidates = [
      { id: 't-regex-1', title: 'Fix [v1.2]+ (a*b?^$)', projectId: 'p1' },
      { id: 't-regex-2', title: 'Parse (foo|bar){2}\\baz', projectId: 'p1' },
    ];
    expect(
      normalizeCoordinatorTaskLinks(
        'Tracking Fix [v1.2]+ (a*b?^$) and **Parse (foo|bar){2}\\baz** now.',
        specialCandidates,
      ),
    ).toBe(
      'Tracking [Fix \\[v1.2\\]+ (a*b?^$)](todo:t-regex-1) and [Parse (foo|bar){2}\\\\baz](todo:t-regex-2) now.',
    );

    const wildcardAttempt = 'Tracking Fix v1X2 (ab) and Parse foo now.';
    expect(normalizeCoordinatorTaskLinks(wildcardAttempt, specialCandidates)).toBe(wildcardAttempt);

    const source = readFileSync(
      resolve(import.meta.dirname, '../src/services/coordinator/coordinator-task-links.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/function\s+escapeRegExp\b/);
    expect(source).toMatch(
      /import\s*\{[^}]*\bescapeRegExp\b[^}]*\}\s*from\s*['"]@cairn\/shared['"]/,
    );
  });
});
