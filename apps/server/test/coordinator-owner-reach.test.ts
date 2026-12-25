import { readFileSync } from 'node:fs';
import type { TodoRecord } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, notification } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { finishCoordinatorTurn } from '../src/services/coordinator/coordinator-steps.js';
import { COORDINATOR_PROTOCOL_PROMPT } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { settleWakePrompt } from '../src/services/coordinator/prompts.js';
import { wakeFacts } from '../src/services/coordinator/service.js';
import { RECURRENCE_NEXT } from '../src/services/memory/memory-corrections.js';
import { bootServer } from './helpers.js';
import { testCoordinatorMcpTools } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const SNAKE_TOKEN = /\b[a-z]+(?:_[a-z]+)+\b/g;
const RETIRED_COORDINATOR_TOOLS = new Set([
  'answer_question',
  'archive_tasks',
  'ask_user',
  'attach_file',
  'browser_act',
  'browser_navigate',
  'browser_snapshot',
  'cancel_builds',
  'channel_messages',
  'complete_todos',
  'connect_repo',
  'create_project',
  'create_skill',
  'delete_memory',
  'delete_secrets',
  'delete_tasks',
  'dispatch_task',
  'inspect_run',
  'mcp_servers',
  'memory_search',
  'memory_write',
  'merge_builds',
  'message_thread',
  'move_task',
  'needs_you',
  'notify_user',
  'pull_requests',
  'find_thread',
  'read_attachment',
  'read_history',
  'read_thread',
  'read_result',
  'request_project_code',
  'request_secret',
  'save_memory',
  'search_history',
  'set_secret',
  'show_chart',
  'show_diff',
  'unarchive_tasks',
  'unwatch_todos',
  'update_memory',
  'update_project',
  'update_skill',
  'update_todo',
  'user_computer_browser',
  'user_computer_shell',
  'watch_todos',
  'workflow_runs',
]);

function todoRecord(over: Partial<Record<keyof TodoRecord, unknown>> = {}): TodoRecord {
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

function toolNamesIn(text: string): string[] {
  return [...new Set(text.match(SNAKE_TOKEN) ?? [])].filter((name) =>
    RETIRED_COORDINATOR_TOOLS.has(name),
  );
}

const PROMPT_SOURCES = [
  'src/services/coordinator/wakes.ts',
  'src/services/coordinator/messages.ts',
  '../../packages/shared/src/coordinator-responsiveness.ts',
];

describe('every tool a Coordinator prompt names is on the Coordinator tool surface', () => {
  test('wake prompts, protocol prompt and prompt sources only name offered tools', () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const offered = new Set(testCoordinatorMcpTools(s).map((tool) => tool.name));
    const rendered: Record<string, string> = {
      protocol: COORDINATOR_PROTOCOL_PROMPT,
      memoryRecurrence: RECURRENCE_NEXT,
      settle: settleWakePrompt(s.db, todoRecord({ phase: 'done' })),
      ...Object.fromEntries(
        (['failed', 'blocked', 'hand_back'] as const).map((kind) => [
          kind,
          wakeFacts(kind, todoRecord(), kind === 'failed' ? 'boom' : 'blocker'),
        ]),
      ),
      ...Object.fromEntries(
        PROMPT_SOURCES.map((path) => [
          path,
          readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'),
        ]),
      ),
    };
    const missing = Object.entries(rendered).flatMap(([where, text]) =>
      toolNamesIn(text)
        .filter((name) => !offered.has(name))
        .map((name) => `${where}: ${name}`),
    );
    expect(missing).toEqual([]);
  });
});

describe('a finished task reaches the owner without notify_user', () => {
  function seedThread(s: ReturnType<typeof bootServer>, threadId: string) {
    const now = nowMs();
    s.db
      .insert(chief)
      .values({
        id: `chief-${threadId}`,
        userId: s.user.id,
        teamId: s.team.id,
        watches: [],
        wakes: [],
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: `chief-${threadId}`,
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'Coordinator',
        createdAt: now,
        updatedAt: now,
        sessionRuntime: 'pi',
        sessionId: `sess-${threadId}`,
        sessionOpenedAt: now,
      })
      .run();
  }

  function finishWakeTurn(trigger: 'settle' | 'failed' | 'wake', reply: string | null) {
    const s = bootServer({ authToken: `owner-token-${trigger}` });
    disposables.push(() => s.dispose());
    const threadId = `chief-thread-${trigger}`;
    seedThread(s, threadId);
    const stepId = `step-${trigger}`;
    if (reply !== null) {
      s.db
        .insert(chiefMessage)
        .values({
          id: `chief-msg-${stepId}`,
          threadId,
          role: 'assistant',
          content: [{ type: 'text', text: reply }],
          createdAt: nowMs(),
        })
        .run();
    }
    finishCoordinatorTurn(
      {
        db: s.db,
        hub: s.hub,
        convHub: s.convHub,
        machineHub: s.machineHub,
        user: s.user,
        box: s.secretBox,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
      },
      {
        id: stepId,
        buildId: threadId,
        kind: 'chief',
        machineId: null,
        status: 'claimed',
        archiveStop: null,
        stallState: null,
        sessionId: null,
        checkpointCommit: null,
        claimedAt: nowMs(),
        lastHeartbeatAt: null,
        lastProgressAt: null,
        finishedAt: null,
        prompt: `[wake:${trigger}] provenance=watch:todo-1\n任务已处理`,
        turnOrigin: 'woken',
        promptOrigin: null,
        scopeProjectId: null,
        ownerMessageIds: [],
        ownerSaid: null,
        byPerson: false,
        freshSession: false,
        holdReason: null,
        holdUntil: null,
        holdCount: 0,
        claimCount: 0,
        failureCode: null,
        mcpGrant: null,
        claimedRepo: null,
        claimedRepoId: null,
        targetMachineId: null,
        routedFromMachineId: null,
        routedReason: null,
        createdAt: nowMs(),
      },
      { status: 'success', sessionId: 'sess-1' },
    );
    return s.db
      .select()
      .from(notification)
      .where(and(eq(notification.entityId, threadId), eq(notification.type, 'chief_message')))
      .all();
  }

  test('the plain reply of a settle wake becomes a notification', () => {
    const rows = finishWakeTurn('settle', '登录页做好了，点任务就能看。');
    expect(rows.map((row) => row.snippet)).toEqual(['登录页做好了，点任务就能看。']);
  });

  test('the plain reply of a failed wake becomes a notification', () => {
    const rows = finishWakeTurn('failed', '登录页没跑成，是执行机掉线了。');
    expect(rows.map((row) => row.snippet)).toEqual(['登录页没跑成，是执行机掉线了。']);
  });

  test('a settle wake that ends without text notifies nobody', () => {
    expect(finishWakeTurn('settle', null)).toEqual([]);
  });

  test('a timer wake stays silent: its text is not shown to the owner', () => {
    expect(finishWakeTurn('wake', '我先等着。')).toEqual([]);
  });
});
