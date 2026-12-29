import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitReceiptStreamPayload, type MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine, project, session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { applyOarQuotaWait, sweepQuotaWaitSteps } from '../src/services/providers/quota-wait.js';
import type { AppContext } from '../src/system/context.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

const HOUR_MS = 60 * 60 * 1000;

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function antigravity(accountId: string, state: 'usable' | 'limited'): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    antigravity: { installed: true, authenticated: true },
    accounts: {
      antigravity: {
        activeAccountId: accountId,
        accounts: [
          state === 'usable'
            ? { id: accountId, label: 'Antigravity', state: 'signed-in', paused: false }
            : {
                id: accountId,
                label: 'Antigravity',
                state: 'limited',
                paused: false,
                limitedUntil: nowMs() + 5 * HOUR_MS,
              },
        ],
      },
    },
  };
}

function runner(s: TestServer, name: string) {
  const id = insertMachine(s, {
    name,
    kind: 'remote',
    capabilities: antigravity(`acct-${name}`, 'usable'),
  });
  const events: Array<Record<string, unknown>> = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, id, (event) => {
      events.push(event as Record<string, unknown>);
    }),
  );
  return { id, workerEvents: () => events.filter((event) => event.type === 'oar.worker') };
}

function checkout(origin: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-quota-resume-checkout-'));
  disposables.push(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', dir]);
  if (origin !== null) execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
  return dir;
}

async function taskStoppedOnQuotaOnHolder(origin: string | null) {
  const s = bootServer({ authToken: null });
  disposables.push(() => s.dispose());
  const holder = runner(s, 'tw-dev');
  const other = runner(s, 'mac-mini');
  const localPath = checkout(origin);
  const projectId = `proj-${Math.random().toString(36).slice(2, 10)}`;
  s.db
    .insert(project)
    .values({
      id: projectId,
      name: 'cairn',
      teamId: s.team.id,
      repoKind: 'local',
      localPath,
      localMachineId: holder.id,
    })
    .run();
  const dispatched = await req(s.app, 'POST', '/api/oar/worker-sessions', {
    runtime: 'antigravity',
    projectId,
    prompt: '修复看板拖拽后计数不刷新',
    clientMessageId: `client-${projectId}`,
  });
  expect(dispatched.status).toBe(200);
  const sessionId = ((await dispatched.json()) as { workerSessionId: string }).workerSessionId;
  expect(holder.workerEvents()[0]?.workspace).toMatchObject({ repoKind: 'local', localPath });
  await oarStreamStoreOf(s.ctx).append({
    sessionId,
    runEpoch: 1,
    records: [
      { oarSeq: 0, at: nowMs(), kind: 'assistant', payload: { text: '在看计数逻辑。' } },
      {
        oarSeq: 1,
        at: nowMs(),
        kind: 'error',
        payload: { event: 'turn_ended', outcome: 'failed', failure: 'quota', reason: 'quota' },
      },
      {
        oarSeq: 2,
        at: nowMs(),
        kind: 'tool',
        payload: gitReceiptStreamPayload({
          branch: `cairn/task-${sessionId}`,
          headSha: 'c7e451ca06c2d84b7fc05201734544bbadbd4b27',
          ahead: 0,
          files: [],
          pushed: false,
          reason: 'no_changes',
        }),
      },
    ],
  });
  s.db
    .update(machine)
    .set({ capabilities: antigravity('acct-tw-dev', 'limited') })
    .where(eq(machine.id, holder.id))
    .run();
  applyOarQuotaWait(
    { db: s.db, hub: s.hub, user: s.user },
    {
      sessionId,
      teamId: s.team.id,
      block: {
        kind: 'quota',
        providerId: 'antigravity',
        label: 'Antigravity',
        reason: 'quota',
        retryAfterMs: HOUR_MS,
      },
    },
  );
  s.db
    .insert(todo)
    .values({
      id: `todo-${sessionId}`,
      teamId: s.team.id,
      projectId,
      title: '修复看板拖拽后计数不刷新',
      phase: 'building',
      phaseAt: nowMs(),
      seqNum: 185,
      latestBuildId: sessionId,
    })
    .run();
  const sweep = () =>
    sweepQuotaWaitSteps(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) },
      nowMs() + 2 * HOUR_MS,
    );
  const sessionRow = () => s.db.select().from(session).where(eq(session.id, sessionId)).get();
  const park = (status: 'rate_limited' | 'parked_offline') =>
    s.db.update(session).set({ status }).where(eq(session.id, sessionId)).run();
  return { holder, other, projectId, sweep, sessionRow, park };
}

describe('a quota wait that resumes on a runner other than the local project holder', () => {
  test('sends that runner a clone of the checkout origin, not the holder folder', async () => {
    const origin = 'https://github.com/acme/cairn.git';
    const { holder, other, projectId, sweep, sessionRow } =
      await taskStoppedOnQuotaOnHolder(origin);

    expect(await sweep()).toBe(1);

    expect(holder.workerEvents()).toHaveLength(1);
    expect(other.workerEvents()).toHaveLength(1);
    expect(other.workerEvents()[0]).toMatchObject({
      runEpoch: 2,
      workspace: { repoKind: 'github', projectId, cloneUrl: origin },
    });
    expect(sessionRow()).toMatchObject({ machineId: other.id, runEpoch: 2, status: 'opening' });
  });

  test.each(['rate_limited', 'parked_offline'] as const)(
    "carries the handoff brief and runs on that runner's own account from %s",
    async (status) => {
      const { other, sweep, sessionRow, park } = await taskStoppedOnQuotaOnHolder(
        'https://github.com/acme/cairn.git',
      );
      park(status);

      expect(await sweep()).toBe(1);

      const resumed = other.workerEvents()[0] as { prompt?: string; accountId?: string };
      expect(resumed.prompt).toContain(
        'You are resuming an existing task in this exact workspace.',
      );
      expect(resumed.prompt).toContain('Task goal: 修复看板拖拽后计数不刷新');
      expect(resumed.prompt).toContain('assistant: 在看计数逻辑。');
      expect(resumed.prompt).not.toContain('wait is over');
      expect(resumed.accountId).toBe('acct-mac-mini');
      expect(sessionRow()?.runtimeSessionId).toBeNull();
    },
  );

  test('stays parked when the checkout has no origin to clone elsewhere', async () => {
    const { other, sweep, sessionRow } = await taskStoppedOnQuotaOnHolder(null);

    expect(await sweep()).toBe(0);

    expect(other.workerEvents()).toEqual([]);
    expect(sessionRow()).toMatchObject({ runEpoch: 1, status: 'rate_limited' });
  });
});
