import type { StreamRecord } from '@cairn/shared';
import { eq, like } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  oarSessionFollowup,
  session as sessionTable,
  todo,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  collectHandoffFacts,
  deterministicHandoffBrief,
} from '../src/runtime/oar/oar-handoff-facts.js';
import { buildOarWorkerEventPlan } from '../src/runtime/oar/worker-dispatch-event-plan.js';
import {
  enrichLegacyUserRecordOrigin,
  resolveFollowupInputOrigin,
} from '../src/runtime/oar/worker-dispatch-followup-store.js';
import { advanceMergeQueues } from '../src/runtime/tasks/task-ship.js';
import { mainCatchUpPrompt, sweepWaitingTaskTests } from '../src/state/projects/main-catch-up.js';
import {
  board,
  CLEAN_A,
  CONFLICT_A,
  catchUpAt,
  conflictAt,
  LOCAL_PATH,
  MAIN_A,
  MAIN_B,
} from './task-merge-harness.js';

describe('when main moves, a waiting task is only test-merged and marked', () => {
  test('a conflicting task gets a quiet mark and nothing is handed back; a clean test clears it', async () => {
    const t = await board();
    let from = t.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    const request = await t.answerTestMerge(CONFLICT_A, from);
    expect(request).toMatchObject({ baseBranch: 'main', source: { kind: 'origin' } });
    await expect
      .poll(() => t.task().mergeConflict)
      .toEqual({ state: 'conflict', files: ['src/board.tsx'] });
    expect(t.task().phase).toBe('waiting_merge');
    expect(t.catchUps()).toHaveLength(0);

    from = t.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    expect(t.sent.slice(from).some((e) => e.type === 'workspace.test_merge')).toBe(false);
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs() + 6 * 60_000);
    await t.answerTestMerge(CLEAN_A, from);
    await expect.poll(() => t.task().mergeConflict).toBeUndefined();
  });

  test('an archived task or one whose runner is offline is not tested', async () => {
    const t = await board();
    t.srv.db.update(todo).set({ archivedAt: nowMs() }).where(eq(todo.id, 'todo_box')).run();
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    t.srv.db.update(todo).set({ archivedAt: null }).where(eq(todo.id, 'todo_box')).run();
    t.disconnect();
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs() + 6 * 60_000);
    expect(t.sent.some((e) => e.type === 'workspace.test_merge')).toBe(false);
  });
});

describe('a waiting task whose branch is already in main', () => {
  test('is settled to done by the next background test', async () => {
    const t = await board();
    const from = t.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    await t.answerTestMerge({ status: 'contained', baseSha: MAIN_A }, from);
    await expect.poll(() => t.task().phase).toBe('done');
  });

  test('settles eligible needs_input without parked question, but spares prior-landed needs_input discussions', async () => {
    const t = await board();
    t.srv.db
      .update(todo)
      .set({ phase: 'needs_input', hasChanges: true })
      .where(eq(todo.id, 'todo_box'))
      .run();
    const from = t.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    await t.answerTestMerge({ status: 'contained', baseSha: MAIN_A }, from);
    await expect.poll(() => t.task().phase).toBe('done');

    const t2 = await board();
    t2.srv.db
      .update(todo)
      .set({ phase: 'needs_input', hasChanges: true })
      .where(eq(todo.id, 'todo_box'))
      .run();
    t2.srv.db
      .update(sessionTable)
      .set({ ship: { state: 'shipped', target: 'main', headSha: MAIN_A, at: nowMs() } })
      .where(eq(sessionTable.id, 'sess_box'))
      .run();
    const from2 = t2.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t2.srv.ctx), nowMs() + 6 * 60_000);
    expect(t2.sent.slice(from2).some((e) => e.type === 'workspace.test_merge')).toBe(false);
    expect(t2.task().phase).toBe('needs_input');

    const t3 = await board();
    t3.srv.db
      .update(todo)
      .set({ phase: 'needs_input', hasChanges: true })
      .where(eq(todo.id, 'todo_box'))
      .run();
    const coordThreadId = t3.srv.db.select().from(chiefThread).all()[0]?.id ?? '';
    if (!coordThreadId) throw new Error('expected seeded chiefThread');
    t3.srv.db
      .insert(chiefMessage)
      .values({
        id: 'parked-q-box',
        threadId: coordThreadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: 'ask_user_question',
          requestId: 'parked-q-box',
          status: 'pending',
          parkedAt: nowMs(),
          questions: [{ header: 'Design', question: 'Which option?', options: [{ label: 'A' }] }],
          answers: null,
          askedFor: ['oar-question-session:sess_box'],
        }),
        projectId: null,
        createdAt: nowMs(),
      })
      .run();
    const from3 = t3.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t3.srv.ctx), nowMs() + 12 * 60_000);
    expect(t3.sent.slice(from3).some((e) => e.type === 'workspace.test_merge')).toBe(false);
    expect(t3.task().phase).toBe('needs_input');
  });
});

describe('pressing 合并 tests against main at that moment', () => {
  test('a clean branch goes straight to the merge turn', async () => {
    const t = await board();
    const from = t.sent.length;
    expect((await t.pressMerge()).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from);
    await expect.poll(() => t.frameAt(2)?.clientMessageId).toMatch(/^ship-/);
    expect(t.catchUps()).toHaveLength(0);
  });

  test('a conflict catches up first, then merges, and a landing tests the other waiting tasks', async () => {
    const t = await board();
    await t.seedTask('other', 2);
    await t.catchUpThenAnswer();
    expect(t.catchUps()[0]?.text).toContain('git fetch origin main');
    expect(t.catchUps()[0]?.text).toContain('redesign the board page');
    expect(t.task()).toMatchObject({ phase: 'building', mergeConflict: { state: 'handing_back' } });
    expect((await t.pressMerge()).status).toBe(409);

    const wakesBefore = t.coordinatorWakes().length;
    const from = t.sent.length;
    await t.finishTurn(2, 'Merged main and rebuilt the count box on the new board.');
    expect(t.task().phase).toBe('waiting_merge');
    await t.answerTestMerge(CLEAN_A, from);
    await expect.poll(() => t.frameAt(3)?.clientMessageId).toMatch(/^ship-/);
    expect(t.task().mergeConflict).toBeUndefined();
    expect(t.coordinatorWakes()).toHaveLength(wakesBefore);

    const landed = t.sent.length;
    await t.finishShip(3);
    expect(t.sessionRow()?.ship).toMatchObject({ state: 'shipped', target: 'main' });
    const request = await t.answerTestMerge(CONFLICT_A, landed);
    expect(request.workspace).toContain('sess-other');
    await expect.poll(() => t.task('other').mergeConflict?.state).toBe('conflict');
  });

  test('an agent that needs the owner leaves the task stuck with one notice and ends the merge', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    await t.finishTurn(2, 'NEEDS_OWNER: main removed the board header the box sits in');
    expect(t.task()).toMatchObject({
      phase: 'waiting_merge',
      mergeConflict: {
        state: 'stuck',
        files: ['src/board.tsx'],
        reason: 'main removed the board header the box sits in',
      },
    });
    expect(t.sessionRow()?.ship).toBeNull();
    expect(t.stuckNotices()).toHaveLength(1);
    expect(t.frameAt(3)).toBeUndefined();

    const reply = await t.srv.app.request('/api/oar/sessions/sess_box/input', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Put the box in the new sidebar instead.',
        clientMessageId: 'cm-owner',
      }),
    });
    expect(reply.status).toBe(200);
    expect(t.task().mergeConflict).toBeUndefined();
  });

  test('a catch-up that still conflicts with the same main is stuck, naming the files', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    const from = t.sent.length;
    await t.finishTurn(2, 'Done.');
    await t.answerTestMerge(CONFLICT_A, from);
    await expect.poll(() => t.task().mergeConflict?.state).toBe('stuck');
    expect(t.task().mergeConflict).toMatchObject({ reason: 'src/board.tsx' });
    expect(t.stuckNotices()).toHaveLength(1);
    expect(t.sessionRow()?.ship).toBeNull();
  });

  test('main moving again during the catch-up catches up once more against the newer main', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    const from = t.sent.length;
    await t.finishTurn(2, 'Merged main.');
    await t.answerTestMerge({ status: 'conflict', ...conflictAt(MAIN_B) }, from);
    await expect.poll(() => t.frameAt(3)?.clientMessageId).toMatch(catchUpAt(MAIN_B));
    expect(t.catchUps()).toHaveLength(2);
    expect(t.stuckNotices()).toHaveLength(0);
    expect(t.task().mergeConflict).toEqual({ state: 'handing_back' });
  });

  test('a runner that goes offline during the catch-up leaves the task waiting on that machine', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    t.disconnect();
    expect(t.task()).toMatchObject({
      phase: 'building',
      mergeConflict: { state: 'handing_back' },
      waitingOn: { on: 'machine', waitingFor: { name: 'tw-dev' } },
    });
  });

  test('a catch-up that runs out of quota keeps catching up', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    await t.finishTurn(2, '', 'rate_limited');
    expect(t.task()).toMatchObject({ phase: 'building', mergeConflict: { state: 'handing_back' } });
    expect(t.stuckNotices()).toHaveLength(0);
    expect(t.catchUps()).toHaveLength(1);
  });

  test('the owner stopping the catch-up clears the mark and ends the merge', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    await t.postStatus(2, 'active');
    expect((await t.pressStop()).status).toBe(200);
    expect(t.task()).toMatchObject({ phase: 'waiting_merge' });
    expect(t.task().mergeConflict).toBeUndefined();
    expect(t.sessionRow()?.ship).toBeNull();
    expect(t.stuckNotices()).toHaveLength(0);
    expect((await t.pressMerge()).status).toBe(202);
  });

  test('pressing 合并 again after stopping a catch-up catches up again against the same main', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    await t.postStatus(2, 'active');
    expect((await t.pressStop()).status).toBe(200);
    const from = t.sent.length;
    expect((await t.pressMerge()).status).toBe(202);
    await t.answerTestMerge(CONFLICT_A, from);
    await expect.poll(() => t.frameAt(3)?.clientMessageId).toMatch(catchUpAt(MAIN_A));
    expect(t.catchUps()).toHaveLength(2);
  });

  test('the owner stopping the merge turn ends the merge so it can be pressed again', async () => {
    const t = await board();
    const from = t.sent.length;
    expect((await t.pressMerge()).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from);
    await expect.poll(() => t.frameAt(2)?.clientMessageId).toMatch(/^ship-/);
    await t.postStatus(2, 'active');
    expect((await t.pressStop()).status).toBe(200);
    expect(t.sessionRow()?.ship?.state).toBe('failed');
    expect(t.task().phase).toBe('waiting_merge');
    expect((await t.pressMerge()).status).toBe(202);
  });

  test('background testMerge returning contained does not mark todo done while a concurrent ship is active', async () => {
    const t = await board();
    const bgFrom = t.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    await expect
      .poll(() => t.sent.slice(bgFrom).some((f) => f.type === 'workspace.test_merge'))
      .toBe(true);

    expect((await t.pressMerge()).status).toBe(202);
    expect(t.sessionRow()?.ship?.state).toBe('shipping');

    await t.answerTestMerge({ status: 'contained', baseSha: MAIN_A }, bgFrom);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(t.task().phase).toBe('waiting_merge');
    expect(t.sessionRow()?.ship?.state).toBe('shipping');

    advanceMergeQueues(oarWorkerDispatchOf(t.srv.ctx));
    expect(t.task().phase).toBe('waiting_merge');
    expect(t.sessionRow()?.ship?.state).toBe('shipping');
  });

  test('a local project is tested against and caught up from the owner’s checkout', async () => {
    const t = await board({ repoKind: 'local' });
    const from = t.sent.length;
    expect((await t.pressMerge()).status).toBe(202);
    const request = await t.answerTestMerge(CONFLICT_A, from);
    expect(request.source).toEqual({ kind: 'local', path: LOCAL_PATH });
    await expect.poll(() => t.catchUps()[0]?.text).toContain(`git fetch "${LOCAL_PATH}" main`);
  });

  test('mainCatchUpPrompt drops unrelated directory files and caps mainCommits length and count', () => {
    const mainFiles = [
      'src/same-dir-1.tsx',
      'src/same-dir-2.tsx',
      ...Array.from({ length: 198 }, (_, i) => `unrelated/pkg-${i}/file-${i}.ts`),
    ];
    const mainCommits = Array.from(
      { length: 20 },
      (_, i) => `feat(mod-${i}): ${'long-subject-'.repeat(25)}`,
    );
    const prompt = mainCatchUpPrompt({
      baseSha: MAIN_A,
      baseBranch: 'main',
      source: { kind: 'origin' },
      files: ['src/a.tsx', 'src/b.tsx', 'src/c.tsx'],
      mainFiles,
      mainCommits,
    });
    expect(prompt.length).toBeLessThan(4_000);
    expect(prompt).toContain('src/a.tsx');
    expect(prompt).toContain('src/b.tsx');
    expect(prompt).toContain('src/c.tsx');
    expect(prompt).toContain('src/same-dir-1.tsx');
    expect(prompt).toContain('src/same-dir-2.tsx');
    expect(prompt).not.toContain('unrelated/pkg-0/file-0.ts');
    const commitsSection = prompt.split('Its new commits:\n')[1]?.split('\n\nFiles `')[0] ?? '';
    const listedCommits = commitsSection
      .split('\n')
      .filter((line) => line.startsWith('- ') && !line.startsWith('- ... and '));
    expect(listedCommits.length).toBeLessThanOrEqual(10);
    for (const line of listedCommits) {
      expect(line.length - 2).toBeLessThanOrEqual(120);
    }
    expect(commitsSection).toMatch(/and 10 more commit\(s\)/);
  });

  test('handBackForMainCatchUp records origin=system and resolves automation main-catch-up origin', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    const row = t.srv.db
      .select()
      .from(oarSessionFollowup)
      .where(like(oarSessionFollowup.clientMessageId, 'main-catch-up-%'))
      .get();
    expect(row).toBeDefined();
    expect(row?.origin).toBe('system');
    expect(resolveFollowupInputOrigin(t.srv.db, 'sess_box', row!)).toEqual({
      kind: 'automation',
      source: 'main-catch-up',
    });
    expect(
      enrichLegacyUserRecordOrigin(t.srv.db, 'sess_box', {
        text: 'legacy catchup',
        clientMessageId: 'main-catch-up-abc-1',
      }),
    ).toMatchObject({
      origin: { kind: 'automation', source: 'main-catch-up' },
    });
  });
});

describe('handoff brief keeps initial goal, avoids fake rate-limit wording, and coalesces tool frames', () => {
  test('account_changed and compaction briefs omit rate-limit wording and coalesce OAR tool lifecycle frames by callId', async () => {
    const noisyRecords: StreamRecord[] = [
      {
        sessionId: 'sess-handoff',
        runEpoch: 1,
        oarSeq: 1,
        globalSeq: 1,
        at: 1_000,
        kind: 'error',
        payload: { failure: 'quota', reason: 'quota reached hours ago' },
      },
      {
        sessionId: 'sess-handoff',
        runEpoch: 2,
        oarSeq: 2,
        globalSeq: 2,
        at: 2_000,
        kind: 'tool',
        payload: { stage: 'started', callId: 'call-read-1', tool: 'read_file' },
      },
      {
        sessionId: 'sess-handoff',
        runEpoch: 2,
        oarSeq: 3,
        globalSeq: 3,
        at: 2_100,
        kind: 'tool',
        payload: {
          stage: 'input',
          callId: 'call-read-1',
          input: { Path: 'apps/server/src/example.ts' },
        },
      },
      {
        sessionId: 'sess-handoff',
        runEpoch: 2,
        oarSeq: 4,
        globalSeq: 4,
        at: 2_200,
        kind: 'tool',
        payload: { stage: 'ended', callId: 'call-read-1', result: 'ok' },
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        sessionId: 'sess-handoff',
        runEpoch: 2,
        oarSeq: i + 5,
        globalSeq: i + 5,
        at: 3_000 + i * 100,
        kind: 'tool' as const,
        payload: {
          type: 'tool',
          stage: 'input',
          callId: `call-anon-${i}`,
          input: { blob: 'x'.repeat(200) },
        },
      })),
    ];
    const store = {
      readAll: () => noisyRecords,
      readSessionMetadata: () => ({
        prompt: 'The owner answered the question that paused this work.',
      }),
    };
    const linkedTodoRow = {
      spec: '原始页面排版重构需求',
      request: null,
      decisions: [],
      sourceKind: 'orchestration' as const,
      sourceRef: null,
    };
    const accountFacts = await collectHandoffFacts(
      { store },
      {
        sessionId: 'sess-handoff',
        linkedTodoRow,
        reason: 'account_changed',
      },
    );
    const accountBrief = deterministicHandoffBrief(accountFacts);
    expect(accountBrief).toContain('原始页面排版重构需求');
    expect(accountBrief).not.toContain('The previous run was parked by provider rate limiting');
    expect(accountBrief).not.toContain('Why the previous run stopped: rate limited');
    expect(accountBrief).not.toContain('tool tool');
    expect(accountBrief).toContain('tool read_file: apps/server/src/example.ts (ok)');
    expect(accountBrief.match(/tool read_file/g)).toHaveLength(1);

    const compactionFacts = await collectHandoffFacts(
      { store },
      {
        sessionId: 'sess-handoff',
        linkedTodoRow,
        reason: 'compaction',
      },
    );
    const compactionBrief = deterministicHandoffBrief(compactionFacts);
    expect(compactionBrief).not.toContain('The previous run was parked by provider rate limiting');
    expect(compactionBrief).not.toContain('Why the previous run stopped: rate limited');
    expect(compactionBrief.toLowerCase()).toContain('compaction');
  });

  test('buildOarWorkerEventPlan.recordMetadata preserves initial prompt and writes lastPrompt on subsequent epochs', async () => {
    const t = await board();
    const originalPrompt = oarStreamStoreOf(t.srv.ctx).readSessionMetadata('sess_box')?.prompt;
    expect(originalPrompt).toBeTruthy();

    const followPlan = buildOarWorkerEventPlan(oarWorkerDispatchOf(t.srv.ctx), {
      sessionId: 'sess_box',
      runtime: 'codex',
      runEpoch: 2,
      clientMessageId: 'cm-followup',
      prompt: 'Follow-up turn text must not overwrite initial goal',
      projectId: null,
      runner: null,
    });
    followPlan.recordMetadata();
    const afterSecond = oarStreamStoreOf(t.srv.ctx).readSessionMetadata('sess_box');
    expect(afterSecond?.prompt).toBe(originalPrompt);
    expect(afterSecond?.lastPrompt).toBe('Follow-up turn text must not overwrite initial goal');
  });
});
