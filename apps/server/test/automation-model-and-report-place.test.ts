import { chiefAutomationThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  machine,
  notification,
  schedule,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  ensureAutomationChiefThread,
  relayAutomationResultToTarget,
  resolveAutomationModelChoice,
} from '../src/services/schedules/automation-conversation.js';
import { createScheduleRunner } from '../src/services/schedules/scheduler-fire.js';
import { createSchedule, updateSchedule } from '../src/services/schedules/schedules.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function seedChiefThread(s: TestServer, id: string, archivedAt: number | null = null): string {
  const now = nowMs();
  const chiefId = `chief-${id}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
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
      id,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      sessionId: `sess-${id}`,
      sessionOpenedAt: now,
      title: id,
      activeRun: null,
      archivedAt,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

describe('issue #7536: automation modelChoice and reportThreadId', () => {
  test('persists optional modelChoice and reportThreadId and rejects invalid reportThreadId', () => {
    const s = boot();
    const ownerThreadId = seedChiefThread(s, 'ct-owner-1');
    const reportThreadId = seedChiefThread(s, 'ct-report-1');
    const archivedThreadId = seedChiefThread(s, 'ct-archived-1', nowMs());
    expect(() =>
      createSchedule(
        { db: s.db, hub: s.hub },
        {
          teamId: s.team.id,
          chiefThreadId: ownerThreadId,
          kind: 'hourly',
          at: nowMs() + 600_000,
          prompt: 'Check status',
          createdBy: s.user.id,
          reportThreadId: 'ct-missing',
        },
      ),
    ).toThrow(/not found/i);
    expect(() =>
      createSchedule(
        { db: s.db, hub: s.hub },
        {
          teamId: s.team.id,
          chiefThreadId: ownerThreadId,
          kind: 'hourly',
          at: nowMs() + 600_000,
          prompt: 'Check status',
          createdBy: s.user.id,
          reportThreadId: archivedThreadId,
        },
      ),
    ).toThrow(/archived/i);
    const created = createSchedule(
      { db: s.db, hub: s.hub },
      {
        teamId: s.team.id,
        chiefThreadId: ownerThreadId,
        kind: 'hourly',
        at: nowMs() + 600_000,
        prompt: 'Check status',
        createdBy: s.user.id,
        modelChoice: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
        reportThreadId,
      },
    );
    expect(created.modelChoice).toEqual({
      provider: 'codebuddy',
      modelId: 'hy4flash-free',
      thinkingLevel: null,
    });
    expect(created.reportThreadId).toBe(reportThreadId);
    const updated = updateSchedule({ db: s.db, hub: s.hub }, created.id, {
      teamId: s.team.id,
      kind: 'hourly',
      at: nowMs() + 900_000,
      prompt: 'Check status',
      modelChoice: null,
      reportThreadId: null,
    });
    expect(updated?.record.modelChoice).toBeNull();
    expect(updated?.record.reportThreadId).toBeNull();
  });

  test('relays automation result to explicit reportThreadId and falls back when archived or null', () => {
    const s = boot();
    const ownerThreadId = seedChiefThread(s, 'ct-owner-2');
    const reportThreadId = seedChiefThread(s, 'ct-report-2');
    const created = createSchedule(
      { db: s.db, hub: s.hub },
      {
        teamId: s.team.id,
        chiefThreadId: ownerThreadId,
        kind: 'hourly',
        at: nowMs() + 600_000,
        prompt: 'Daily digest',
        createdBy: s.user.id,
        reportThreadId,
      },
    );
    const runThreadId = chiefAutomationThreadId(created.id);
    const dest = relayAutomationResultToTarget(
      { db: s.db, convHub: s.convHub },
      {
        runThreadId,
        stepId: 'step-report-1',
        answerText: 'Digest ready.',
        suppressed: false,
        createdAt: nowMs(),
        scopeProjectId: null,
      },
    );
    expect(dest).toBe(reportThreadId);
    const reportMsgs = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, reportThreadId))
      .all();
    expect(reportMsgs).toHaveLength(1);
    expect(reportMsgs[0]?.content).toEqual([{ type: 'text', text: 'Digest ready.' }]);
    s.db
      .update(chiefThread)
      .set({ archivedAt: nowMs() })
      .where(eq(chiefThread.id, reportThreadId))
      .run();
    const fallbackDest = relayAutomationResultToTarget(
      { db: s.db, convHub: s.convHub },
      {
        runThreadId,
        stepId: 'step-report-2',
        answerText: 'Fallback digest.',
        suppressed: false,
        createdAt: nowMs(),
        scopeProjectId: null,
      },
    );
    expect(fallbackDest).toBe(ownerThreadId);
  });

  test('applies offered modelChoice to automation thread and falls back with notice when unoffered', async () => {
    const s = boot();
    const ownerThreadId = seedChiefThread(s, 'ct-owner-3');
    s.db
      .insert(machine)
      .values({
        id: 'mach-offered',
        teamId: s.team.id,
        name: 'Mac Mini',
        online: true,
        kind: 'remote',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: 6,
          runtimes: [
            {
              runtime: 'codebuddy',
              installState: 'available',
              version: '2.190.0',
              installable: true,
              authState: 'logged_in',
              models: [{ id: 'hy4flash-free', name: 'Hy4 flash' }],
              probedAt: Date.now(),
            },
          ],
          accounts: {
            codebuddy: {
              activeAccountId: 'acct-cb-1',
              accounts: [
                { id: 'acct-cb-1', label: 'CodeBuddy', state: 'signed-in', paused: false },
              ],
              canSignIn: true,
            },
          },
        },
      })
      .run();
    const offered = resolveAutomationModelChoice(s.db, s.team.id, {
      provider: 'codebuddy',
      modelId: 'hy4flash-free',
      thinkingLevel: null,
    });
    expect(offered.effectiveModelChoice).toEqual({
      provider: 'codebuddy',
      modelId: 'hy4flash-free',
      thinkingLevel: null,
    });
    expect(offered.fallbackNotice).toBeNull();
    const unoffered = resolveAutomationModelChoice(s.db, s.team.id, {
      provider: 'codebuddy',
      modelId: 'retired-model-1',
      thinkingLevel: null,
    });
    expect(unoffered.effectiveModelChoice).toBeNull();
    expect(unoffered.fallbackNotice).toContain('codebuddy/retired-model-1');
    const ownerRow = s.db.select().from(chiefThread).where(eq(chiefThread.id, ownerThreadId)).get();
    if (!ownerRow) throw new Error('missing owner thread');
    const now = nowMs();
    const created = createSchedule(
      { db: s.db, hub: s.hub },
      {
        teamId: s.team.id,
        chiefThreadId: ownerThreadId,
        kind: 'once',
        at: now - 1000,
        prompt: 'Run check',
        createdBy: s.user.id,
        modelChoice: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
      },
    );
    const runThreadId = ensureAutomationChiefThread(
      s.db,
      {
        id: created.id,
        prompt: created.prompt,
        projectId: null,
        modelChoice: created.modelChoice ?? null,
      },
      ownerRow,
      now,
    );
    expect(
      s.db.select().from(chiefThread).where(eq(chiefThread.id, runThreadId)).get()?.modelChoice,
    ).toEqual({ provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null });
    s.db
      .update(schedule)
      .set({
        modelChoice: { provider: 'codebuddy', modelId: 'retired-model-1', thinkingLevel: null },
        nextRunAt: now - 1000,
      })
      .where(eq(schedule.id, created.id))
      .run();
    const dueRow = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    if (!dueRow) throw new Error('missing schedule row');
    const runner = createScheduleRunner({
      db: s.db,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      reposDir: s.reposDir,
    });
    await runner.runSchedule(dueRow, now);
    expect(
      s.db.select().from(chiefThread).where(eq(chiefThread.id, runThreadId)).get()?.modelChoice,
    ).toBeNull();
    const notices = s.db.select().from(notification).all();
    expect(
      notices.some(
        (n) =>
          typeof n.snippet === 'string' &&
          n.snippet.includes('codebuddy/retired-model-1') &&
          n.snippet.toLowerCase().includes('default'),
      ),
    ).toBe(true);
  });
});
