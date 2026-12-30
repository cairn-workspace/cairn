import { afterAll, describe, expect, test } from 'vitest';
import {
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  COORDINATOR_PROTOCOL_PROMPT,
  DEFAULT_COORDINATOR_REANCHOR_NOTE,
} from '../src/prompts/coordinator.js';
import {
  formatNeedsInputWakeInstruction,
  formatWakeFactText,
  PURE_BACKEND_MERGE_SUMMARY_RULE,
} from '../src/prompts/coordinator-wakes.js';
import { WORKER_HAND_BACK_INSTRUCTIONS } from '../src/prompts/worker.js';
import { assertCoordinatorStablePrefix } from '../src/services/coordinator/prompt-split.js';
import { renderWakeState, wakeStateToken } from '../src/services/coordinator/wake-state.js';
import { bootServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const dispose of disposables) dispose();
});

describe('Q4 Plan A prompt guidance and task-ownership contracts (#7820)', () => {
  test('worker prompt encodes reader-first clarity, heavy-plan Markdown offload, and ask_user over prose Q1-Q4', () => {
    expect(WORKER_HAND_BACK_INSTRUCTIONS).toMatch(/no rigid sentence quotas/i);
    expect(WORKER_HAND_BACK_INSTRUCTIONS).toMatch(/no mandatory `<details>`/i);
    expect(WORKER_HAND_BACK_INSTRUCTIONS).toContain('`attach_file`');
    expect(WORKER_HAND_BACK_INSTRUCTIONS).toMatch(/\.md\b/);
    expect(WORKER_HAND_BACK_INSTRUCTIONS).toMatch(/rich Markdown preview/i);
    expect(WORKER_HAND_BACK_INSTRUCTIONS).toMatch(/`ask_user`.*Q1|prose Q1/i);
    expect(WORKER_HAND_BACK_INSTRUCTIONS).not.toContain(
      'the task is automatically recorded as finished',
    );
  });

  test('coordinator protocol and reanchor note encode mode dispatch, complete_task with ownerQuote, and needs_input card routing', () => {
    expect(() => assertCoordinatorStablePrefix(COORDINATOR_PROTOCOL_PROMPT)).not.toThrow();
    expect(() => assertCoordinatorStablePrefix(DEFAULT_COORDINATOR_REANCHOR_NOTE)).not.toThrow();

    expect(COORDINATOR_PROTOCOL_PROMPT).toContain("mode: 'plan' | 'execute' | 'lookup'");
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('`complete_task`');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('`ownerQuote`');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('`hasOpenWorkerCard`');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('targetSessionId');

    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toContain('`complete_task`');
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toContain('`ownerQuote`');
  });

  test('coordinator-wakes exports needs_input summary-only vs targetSessionId fallback and pure-backend 3-line merge summary rule', () => {
    const openCardGuidance = formatNeedsInputWakeInstruction({
      sessionId: 'sess-open-1',
      existingWorkerCardId: 'card-open-1',
      taskLinkFirst: 'Start with the task link.',
      warnPrefix: '',
    });
    expect(openCardGuidance).toContain('Do NOT call ask_user again');
    expect(openCardGuidance).toContain('already_reported');
    expect(openCardGuidance).not.toContain('targetSessionId=');

    const fallbackGuidance = formatNeedsInputWakeInstruction({
      sessionId: 'sess-fallback-2',
      existingWorkerCardId: null,
      taskLinkFirst: 'Start with the task link.',
      warnPrefix: '',
    });
    expect(fallbackGuidance).toContain('targetSessionId=sess-fallback-2');
    expect(fallbackGuidance).toContain('ask_user');

    expect(PURE_BACKEND_MERGE_SUMMARY_RULE).toMatch(/3-line/i);
    expect(PURE_BACKEND_MERGE_SUMMARY_RULE).toMatch(/pure-backend/i);

    const settleFact = formatWakeFactText({
      kind: 'settle',
      ref: '[Plan auth](todo:t-plan)',
      todoId: 't-plan',
      headlineToken: 'finished',
      ownerShapedDeliverableRule: '',
      errorMessage: null,
    });
    expect(settleFact).toContain('complete_task');
    expect(settleFact).toContain('ownerQuote');
  });

  test('renderWakeState surfaces 3-line pure-backend merge summary and targetSessionId vs open-card needs_input routing', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const ts = nowMs();

    s.db.insert(projectTable).values({ id: 'p-7820', teamId: s.team.id, name: 'api-core' }).run();
    s.db
      .insert(sessionTable)
      .values([
        {
          id: 'sess-merge-1',
          teamId: s.team.id,
          projectId: 'p-7820',
          kind: 'worker',
          runtime: 'codex',
          status: 'completed',
          epochCursors: {},
          createdAt: ts,
          updatedAt: ts,
        },
        {
          id: 'sess-ask-1',
          teamId: s.team.id,
          projectId: 'p-7820',
          kind: 'worker',
          runtime: 'codex',
          status: 'waiting_question',
          epochCursors: {},
          createdAt: ts,
          updatedAt: ts,
        },
      ])
      .run();

    s.db
      .insert(todoTable)
      .values([
        {
          id: 'todo-merge-1',
          teamId: s.team.id,
          projectId: 'p-7820',
          title: 'Add rate limiter',
          phase: 'waiting_merge',
          mode: 'execute',
          hasChanges: true,
          latestBuildId: 'sess-merge-1',
          phaseAt: ts,
          seqNum: 1,
        },
        {
          id: 'todo-ask-1',
          teamId: s.team.id,
          projectId: 'p-7820',
          title: 'Plan auth migration',
          phase: 'needs_input',
          mode: 'plan',
          hasChanges: false,
          latestBuildId: 'sess-ask-1',
          phaseAt: ts,
          seqNum: 2,
        },
      ])
      .run();

    const mergeWake = renderWakeState(
      s.db,
      wakeStateToken('closing', 'todo-merge-1', { sessionId: 'sess-merge-1' }),
    );
    expect(mergeWake).toMatch(/3-line/i);
    expect(mergeWake).toContain('mergeSessionId=sess-merge-1');

    const fallbackWake = renderWakeState(
      s.db,
      wakeStateToken('closing', 'todo-ask-1', { sessionId: 'sess-ask-1' }),
    );
    expect(fallbackWake).toContain('targetSessionId=sess-ask-1');

    const openCardWake = renderWakeState(
      s.db,
      wakeStateToken('closing', 'todo-ask-1', {
        sessionId: 'sess-ask-1',
        hasOpenWorkerCard: true,
      }),
    );
    expect(openCardWake).toContain('Do NOT call ask_user again');
    expect(openCardWake).not.toContain('targetSessionId=');
  });
});
