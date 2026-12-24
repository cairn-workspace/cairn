import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { session as sessionTable } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  applyOarQuotaWait,
  type QuotaWaitDeps,
  quotaWaitForSession,
  releaseParkedSteps,
  sweepQuotaWaitSteps,
} from '../src/services/providers/quota-wait.js';
import { bootServer, insertMachine, postProject } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

async function setupSession(
  handOffImpl: (input: { sessionId: string; machineId: string }) => Promise<{ runEpoch: number }>,
) {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'quota-race-runner' });
  s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  const projectId = await postProject(s.app, 'quota-race-project', {
    localPath: '/tmp/cairn-quota-race-project',
  });
  const sessionId = 'sess_qa_quota_race_1';
  const now = Date.now();
  s.db
    .insert(sessionTable)
    .values({
      id: sessionId,
      teamId: s.team.id,
      projectId,
      machineId,
      kind: 'worker',
      runtime: 'claude',
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  s.ctx.oarStreamStore?.writeSessionMetadata(sessionId, {
    projectId,
    prompt: 'continue the task',
    model: 'anthropic/claude-sonnet-4-6',
  });
  const baseDispatch = oarWorkerDispatchOf(s.ctx);
  const deps: QuotaWaitDeps = {
    db: s.db,
    hub: s.hub,
    convHub: s.convHub,
    machineHub: s.machineHub,
    user: s.user,
    store: s.ctx.oarStreamStore,
    oarWorkers: () => ({ ...baseDispatch, handOffToRunner: handOffImpl }),
  };
  return { s, deps, sessionId };
}

describe('quota-wait releaseOne race and stale settle (#5813)', () => {
  test('concurrent sweep and releaseParkedSteps invoke handOffToRunner once', async () => {
    let calls = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    const { s, deps, sessionId } = await setupSession(async () => {
      calls += 1;
      await gate;
      return { runEpoch: 2 };
    });
    applyOarQuotaWait(deps, {
      sessionId,
      teamId: s.team.id,
      block: {
        kind: 'quota',
        providerId: 'anthropic',
        label: 'Anthropic',
        reason: '429',
        retryAfterMs: 1_000,
      },
      resetsAt: Date.now() - 5_000,
    });
    const p1 = sweepQuotaWaitSteps(deps, Date.now());
    const p2 = releaseParkedSteps(deps, s.team.id, [sessionId], {
      provider: 'openai',
      modelId: 'gpt-5',
    });
    await Promise.resolve();
    open();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(r1 + r2.length).toBe(1);
  });

  test('new applyOarQuotaWait during releaseOne is not overwritten by stale settleControl', async () => {
    let first = true;
    let depsRef!: QuotaWaitDeps;
    let teamIdRef = '';
    const { s, deps, sessionId } = await setupSession(async ({ sessionId: sid }) => {
      if (first) {
        first = false;
        applyOarQuotaWait(depsRef, {
          sessionId: sid,
          teamId: teamIdRef,
          block: {
            kind: 'quota',
            providerId: 'anthropic',
            label: 'Anthropic',
            reason: 'second 429',
            retryAfterMs: 60_000,
          },
          resetsAt: Date.now() + 60_000,
        });
      }
      return { runEpoch: 2 };
    });
    depsRef = deps;
    teamIdRef = s.team.id;
    applyOarQuotaWait(deps, {
      sessionId,
      teamId: s.team.id,
      block: {
        kind: 'quota',
        providerId: 'anthropic',
        label: 'Anthropic',
        reason: 'first 429',
        retryAfterMs: 1_000,
      },
      resetsAt: Date.now() - 5_000,
    });
    expect(await sweepQuotaWaitSteps(deps, Date.now())).toBe(1);
    const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(row?.status).toBe('rate_limited');
    expect(quotaWaitForSession({ db: s.db }, sessionId)).not.toBeNull();
    expect(await sweepQuotaWaitSteps(deps, Date.now() + 120_000)).toBe(1);
  });
});
