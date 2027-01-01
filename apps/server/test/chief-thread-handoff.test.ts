import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  chiefMessage,
  chief as chiefTable,
  chiefThread,
  project as projectTable,
  schedule as scheduleTable,
  session as sessionTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

describe('explicit /handoff command and clean continuation thread (#5989)', () => {
  test('/handoff via messages builds structured memo, drops raw debug logs, seeds clean thread, and preserves pending todo links', async () => {
    const now = nowMs();
    const giantLog = Array.from(
      { length: 100 },
      (_, i) => `DEBUG frame #${i} at /tmp/noise/c_${i}.js:${i}:1`,
    ).join('\n');

    H.s.db
      .insert(chiefMessage)
      .values([
        {
          id: newUuidv7(),
          threadId: H.threadId,
          role: 'user',
          content:
            'Migrate auth handler in apps/server/src/routes/auth.ts and keep session cookies HttpOnly.',
          projectId: H.projectId,
          createdAt: now - 5000,
        },
        {
          id: newUuidv7(),
          threadId: H.threadId,
          role: 'assistant',
          content: [
            'Decision: Keep session cookies HttpOnly and validate origin headers strictly.',
            'Updated packages/shared/src/auth-policy.ts and apps/server/src/routes/auth.ts.',
            'Verification: pnpm --dir packages/shared run typecheck passed.',
            '```log',
            giantLog,
            '```',
          ].join('\n'),
          projectId: H.projectId,
          createdAt: now - 3000,
        },
      ])
      .run();

    const openTodoId = `todo-${newUuidv7()}`;
    const doneTodoId = `todo-${newUuidv7()}`;
    H.s.db
      .insert(todoTable)
      .values([
        {
          id: openTodoId,
          teamId: H.teamId,
          projectId: H.projectId,
          title: 'Verify cookie rotation in staging',
          spec: '',
          phase: 'todo',
          phaseAt: now,
          seqNum: 101,
          orderIndex: 1,
        },
        {
          id: doneTodoId,
          teamId: H.teamId,
          projectId: H.projectId,
          title: 'Completed setup task',
          spec: '',
          phase: 'done',
          phaseAt: now,
          seqNum: 102,
          orderIndex: 2,
        },
      ])
      .run();

    H.s.db
      .update(chiefTable)
      .set({
        watches: [
          {
            todoId: openTodoId,
            projectId: H.projectId,
            seqNum: 101,
            title: 'Verify cookie rotation in staging',
            projectName: 'demo',
            phase: 'todo',
            reason: 'dispatch',
            createdAt: now,
            threadId: H.threadId,
            threadTitle: 'Coordinator',
          },
        ],
      })
      .where(eq(chiefTable.id, H.chiefId))
      .run();

    const sessId = `sess-${newUuidv7()}`;
    H.s.db
      .insert(sessionTable)
      .values({
        id: sessId,
        teamId: H.teamId,
        kind: 'worker',
        runtime: 'pi',
        projectId: H.projectId,
        parentChiefThreadId: H.threadId,
        status: 'opening',
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const schedId = `sched-${newUuidv7()}`;
    H.s.db
      .insert(scheduleTable)
      .values({
        id: schedId,
        teamId: H.teamId,
        chiefThreadId: H.threadId,
        kind: 'cron',
        prompt: 'Check staging',
        cron: '0 * * * *',
        tz: 'UTC',
        enabled: true,
        nextRunAt: now + 60_000,
        createdAt: now,
        createdBy: H.userId,
      })
      .run();

    const res = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, {
      content: '/handoff Complete staging verification and cut release',
      clientMessageId: `handoff-${newUuidv7()}`,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      thread: { id: string; projectId: string | null };
      handoff: {
        sourceThreadId: string;
        sourceThreadHref: string;
        memo: {
          goal: string;
          decisions: string[];
          keyFiles: string[];
          openTodos: Array<{ id: string }>;
          verificationStatus: string;
        };
        markdown: string;
      };
    };

    expect(body.thread.id).not.toBe(H.threadId);
    expect(body.handoff.sourceThreadId).toBe(H.threadId);
    expect(body.handoff.sourceThreadHref).toBe(`/app?chief=${encodeURIComponent(H.threadId)}`);
    expect(body.handoff.memo.goal).toBe('Complete staging verification and cut release');
    expect(body.handoff.memo.decisions.some((d) => d.includes('HttpOnly'))).toBe(true);
    expect(body.handoff.memo.keyFiles).toContain('apps/server/src/routes/auth.ts');
    expect(body.handoff.memo.keyFiles).toContain('packages/shared/src/auth-policy.ts');
    expect(body.handoff.memo.openTodos.map((t) => t.id)).toEqual([openTodoId]);
    expect(body.handoff.memo.verificationStatus.toLowerCase()).toContain('typecheck');
    expect(body.handoff.markdown).toContain(`/app?chief=${encodeURIComponent(H.threadId)}`);
    expect(body.handoff.markdown).toContain(
      `[Verify cookie rotation in staging](todo:${openTodoId})`,
    );
    expect(body.handoff.markdown).not.toContain('frame #50');

    expect(
      H.s.db.select().from(chiefThread).where(eq(chiefThread.id, H.threadId)).get()?.archivedAt,
    ).not.toBeNull();
    const newMsgs = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, body.thread.id))
      .all();
    expect(newMsgs.some((m) => m.role === 'system')).toBe(true);
    expect(JSON.stringify(newMsgs)).not.toContain('frame #50');
    expect(JSON.stringify(newMsgs)).toContain(`/app?chief=${encodeURIComponent(H.threadId)}`);

    expect(
      H.s.db
        .select()
        .from(chiefTable)
        .where(eq(chiefTable.id, H.chiefId))
        .get()
        ?.watches.map((w) => w.threadId),
    ).toEqual([body.thread.id]);
    expect(
      H.s.db.select().from(sessionTable).where(eq(sessionTable.id, sessId)).get()
        ?.parentChiefThreadId,
    ).toBe(body.thread.id);
    expect(
      H.s.db.select().from(scheduleTable).where(eq(scheduleTable.id, schedId)).get()?.chiefThreadId,
    ).toBe(body.thread.id);
  });

  test('enforces team and project isolation on /handoff and rejects archived source threads', async () => {
    const now = nowMs();
    const otherTeamId = `team-${newUuidv7()}`;
    const otherProjectId = `proj-${newUuidv7()}`;
    const secondProjectId = `proj-${newUuidv7()}`;

    H.s.db.insert(teamTable).values({ id: otherTeamId, name: 'Other Team', createdAt: now }).run();
    H.s.db
      .insert(projectTable)
      .values([
        { id: otherProjectId, teamId: otherTeamId, name: 'Secret Project' },
        { id: secondProjectId, teamId: H.teamId, name: 'Second Project' },
      ])
      .run();

    const otherTodoId = `todo-${newUuidv7()}`;
    const projATodoId = `todo-${newUuidv7()}`;
    const projBTodoId = `todo-${newUuidv7()}`;
    H.s.db
      .insert(todoTable)
      .values([
        {
          id: otherTodoId,
          teamId: otherTeamId,
          projectId: otherProjectId,
          title: 'CONFIDENTIAL OTHER TEAM TODO',
          spec: '',
          phase: 'todo',
          phaseAt: now,
          seqNum: 1,
          orderIndex: 1,
        },
        {
          id: projATodoId,
          teamId: H.teamId,
          projectId: H.projectId,
          title: 'Project A open item',
          spec: '',
          phase: 'todo',
          phaseAt: now,
          seqNum: 2,
          orderIndex: 2,
        },
        {
          id: projBTodoId,
          teamId: H.teamId,
          projectId: secondProjectId,
          title: 'Project B open item',
          spec: '',
          phase: 'todo',
          phaseAt: now,
          seqNum: 3,
          orderIndex: 3,
        },
      ])
      .run();

    const openRes = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/channels/${H.projectId}`,
      {},
    );
    expect([200, 201]).toContain(openRes.status);
    const channelThread = (await openRes.json()) as { id: string; projectId: string };

    const handoffRes = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${channelThread.id}/handoff`,
      {
        focus: 'Keep working only on Project A',
      },
    );
    expect(handoffRes.status).toBe(201);
    const handoffBody = (await handoffRes.json()) as {
      thread: { id: string; projectId: string | null };
      memo: { openTodos: Array<{ id: string }> };
      markdown: string;
    };
    expect(handoffBody.thread.projectId).toBe(H.projectId);
    expect(handoffBody.memo.openTodos.map((t) => t.id)).toEqual([projATodoId]);
    expect(handoffBody.markdown).not.toContain('CONFIDENTIAL OTHER TEAM TODO');
    expect(handoffBody.markdown).not.toContain('Project B open item');

    expect(
      (
        await req(
          H.s.app,
          'POST',
          `/api/teams/${H.teamId}/chief/threads/${channelThread.id}/handoff`,
          {},
        )
      ).status,
    ).toBe(409);

    const otherThreadId = `chief-${newUuidv7()}`;
    H.s.db
      .insert(chiefThread)
      .values({
        id: otherThreadId,
        chiefId: `chief-${otherTeamId}`,
        userId: 'other-user',
        teamId: otherTeamId,
        projectId: null,
        title: 'Other Team',
        createdAt: now,
        updatedAt: now,
        lastTurnAt: null,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: now,
        pendingSessionResumeAt: null,
        toolDefHashes: {},
        toolResultHashes: {},
        activeRun: null,
      })
      .run();
    expect(
      (
        await req(
          H.s.app,
          'POST',
          `/api/teams/${H.teamId}/chief/threads/${otherThreadId}/handoff`,
          {},
        )
      ).status,
    ).toBe(404);
  });

  test('extracts CJK decisions, numbered items, bold labels, and CJK verification status in /handoff memo', async () => {
    const now = nowMs();
    H.s.db
      .insert(chiefMessage)
      .values([
        {
          id: newUuidv7(),
          threadId: H.threadId,
          role: 'user',
          content: '请更新 apps/server/src/routes/auth.ts 并确认超时策略。',
          projectId: H.projectId,
          createdAt: now - 5000,
        },
        {
          id: newUuidv7(),
          threadId: H.threadId,
          role: 'assistant',
          content: [
            '本会话限定的决定是 DEC-771：超时保持 45 秒。',
            '**结论：**保留 HttpOnly Cookie 并启用双索引校验。',
            '1. 已更新 apps/server/src/routes/auth.ts，移除冗余回退分支。',
            '决定采用方案B',
            '验证：pnpm typecheck 与单测全部通过。',
          ].join('\n'),
          projectId: H.projectId,
          createdAt: now - 3000,
        },
      ])
      .run();

    const res = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${H.threadId}/handoff`,
      {
        focus: '继续完成发布前核验',
        clientMessageId: `handoff-cjk-${newUuidv7()}`,
      },
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      memo: {
        decisions: string[];
        keyFiles: string[];
        verificationStatus: string;
      };
    };

    expect(body.memo.decisions.some((d) => d.includes('DEC-771'))).toBe(true);
    expect(body.memo.decisions.some((d) => d.includes('HttpOnly'))).toBe(true);
    expect(body.memo.decisions.some((d) => d.includes('移除冗余回退分支'))).toBe(true);
    expect(body.memo.decisions.some((d) => d.includes('方案B'))).toBe(true);
    expect(body.memo.keyFiles).toContain('apps/server/src/routes/auth.ts');
    expect(body.memo.verificationStatus).toContain('单测全部通过');
    expect(body.memo.verificationStatus).not.toBe('Not verified yet');
  });
});
