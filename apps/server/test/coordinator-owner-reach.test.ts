import { readFileSync } from 'node:fs';
import { CHIEF_TOOL_NAMES, CORE_COORDINATOR_TOOLS, type TodoRecord } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, notification } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { settleWakePrompt } from '../src/services/chief/prompts.js';
import { wakeFacts } from '../src/services/chief.js';
import { finishCoordinatorTurn } from '../src/services/coordinator-steps.js';
import { RECURRENCE_NEXT } from '../src/services/memory-corrections.js';
import { COORDINATOR_PROTOCOL_PROMPT } from '../src/services/oar-coordinator-supervisor.js';
import { bootServer } from './helpers.js';
import { testCoordinatorMcpTools } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const SNAKE_TOKEN = /\b[a-z]+(?:_[a-z]+)+\b/g;
const RETIRED_COORDINATOR_TOOLS = new Set([
  ...CHIEF_TOOL_NAMES,
  ...CORE_COORDINATOR_TOOLS,
  'notify_user',
  'ask_user',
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
  'src/services/chief/wakes.ts',
  'src/services/chief/messages.ts',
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
        (['gate', 'failed', 'blocked', 'report', 'hand_back'] as const).map((kind) => [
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

  function finishWakeTurn(trigger: 'settle' | 'failed' | 'gate', reply: string | null) {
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

  test('a gate wake stays silent: its text is not shown to the owner', () => {
    expect(finishWakeTurn('gate', '我先等着。')).toEqual([]);
  });
});
