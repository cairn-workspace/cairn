import { machineCapabilitiesSchema } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, routingRule, team as teamTable } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import { dispatchOarWorker } from '../src/services/oar-worker-dispatch.js';
import { readWaitingQuotaWait } from '../src/services/quota-classifier.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setMachineClaudeAccount(
  s: ReturnType<typeof bootServer>,
  machineId: string,
  state: 'signed-in' | 'signed-out' | 'expired' | 'limited' | 'unknown',
  extra: { limitedUntil?: number } = {},
) {
  const existing = s.db
    .select({ capabilities: machineTable.capabilities })
    .from(machineTable)
    .where(eq(machineTable.id, machineId))
    .get();
  const nextCaps = machineCapabilitiesSchema.parse({
    ...(existing?.capabilities ?? {}),
    accounts: {
      claude: {
        activeAccountId: 'system',
        accounts: [
          {
            id: 'system',
            label: '系统默认',
            state,
            paused: false,
            ...(extra.limitedUntil !== undefined ? { limitedUntil: extra.limitedUntil } : {}),
          },
        ],
      },
    },
  });
  s.db
    .update(machineTable)
    .set({
      claudeCodeReport: { installed: true, hostname: machineId, models: [] },
      capabilities: nextCaps,
    })
    .where(eq(machineTable.id, machineId))
    .run();
}

describe('s124: dispatch requires signed-in non-limited active account for CLI runtimes', () => {
  test('routes all 5 claude tasks to signed-in tw-dev even when signed-out macmini is default', async () => {
    const s = bootServer({ authToken: 'tok-s124-1' });
    disposables.push(() => s.dispose());

    const macminiId = insertMachine(s, { name: 'Ians-Mac-mini.local' });
    const twdevId = insertMachine(s, { name: 'tw-dev' });
    setMachineClaudeAccount(s, macminiId, 'signed-out');
    setMachineClaudeAccount(s, twdevId, 'signed-in');

    // Make the signed-out Mac mini the team default to prove dispatch does NOT pick it.
    s.db
      .update(teamTable)
      .set({ defaultMachineId: macminiId })
      .where(eq(teamTable.id, s.team.id))
      .run();

    const rel1 = s.machineHub.subscribeMachine(s.team.id, macminiId, () => {});
    const rel2 = s.machineHub.subscribeMachine(s.team.id, twdevId, () => {});
    try {
      for (let i = 1; i <= 5; i++) {
        const res = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
          prompt: `Claude task ${i}`,
          runtime: 'claude',
          clientMessageId: `s124-five-${i}`,
        });
        expect(res.machineId).toBe(twdevId);
        expect(res.status).toBe('opening');
      }
    } finally {
      rel1();
      rel2();
    }
  });

  test('refuses with reason no-signed-in-runner and vendor when all runners are signed out', async () => {
    const s = bootServer({ authToken: 'tok-s124-2' });
    disposables.push(() => s.dispose());

    const macminiId = insertMachine(s, { name: 'Ians-Mac-mini.local' });
    const twdevId = insertMachine(s, { name: 'tw-dev' });
    setMachineClaudeAccount(s, macminiId, 'signed-out');
    setMachineClaudeAccount(s, twdevId, 'signed-out');

    const rel1 = s.machineHub.subscribeMachine(s.team.id, macminiId, () => {});
    const rel2 = s.machineHub.subscribeMachine(s.team.id, twdevId, () => {});
    try {
      let caught: unknown;
      try {
        await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
          prompt: 'Claude task with nobody signed in',
          runtime: 'claude',
          clientMessageId: 's124-none',
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpError);
      const httpErr = caught as HttpError;
      expect(httpErr.status).toBe(409);
      expect(httpErr.reason).toBe('no-signed-in-runner');
      expect(httpErr.fields?.vendor).toBe('claude');
      expect(httpErr.message.toLowerCase()).toContain('claude');
      expect(httpErr.message.toLowerCase()).toContain('signed in');

      // Also verify HTTP route JSON payload includes { reason: 'no-signed-in-runner', vendor: 'claude' }.
      const httpRes = await s.app.request('/api/oar/worker-sessions', {
        method: 'POST',
        headers: {
          authorization: 'Bearer tok-s124-2',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          prompt: 'Claude HTTP task',
          runtime: 'claude',
          clientMessageId: 's124-http-none',
        }),
      });
      expect(httpRes.status).toBe(409);
      const body = (await httpRes.json()) as { reason?: string; vendor?: string; error?: string };
      expect(body.reason).toBe('no-signed-in-runner');
      expect(body.vendor).toBe('claude');
    } finally {
      rel1();
      rel2();
    }
  });

  test('parks session as rate_limited with earliest limitedUntil when all runners are limited', async () => {
    const s = bootServer({ authToken: 'tok-s124-3' });
    disposables.push(() => s.dispose());

    const macminiId = insertMachine(s, { name: 'Ians-Mac-mini.local' });
    const twdevId = insertMachine(s, { name: 'tw-dev' });
    const earlier = Date.now() + 10 * 60_000;
    const later = Date.now() + 30 * 60_000;
    setMachineClaudeAccount(s, macminiId, 'limited', { limitedUntil: later });
    setMachineClaudeAccount(s, twdevId, 'limited', { limitedUntil: earlier });

    const rel1 = s.machineHub.subscribeMachine(s.team.id, macminiId, () => {});
    const rel2 = s.machineHub.subscribeMachine(s.team.id, twdevId, () => {});
    try {
      const res = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
        prompt: 'Claude task while limited',
        runtime: 'claude',
        clientMessageId: 's124-limited',
      });
      expect(res.status).toBe('rate_limited');
      expect(res.machineId).toBeNull();
      const wait = readWaitingQuotaWait(s.db, res.workerSessionId);
      expect(wait).not.toBeNull();
      expect(wait?.probeAt).toBe(earlier);
    } finally {
      rel1();
      rel2();
    }
  });

  test('Coordinator dispatch_task tells the owner no runner is signed in to Claude when all runners are signed out', async () => {
    const s = bootServer({ authToken: 'tok-s124-4' });
    disposables.push(() => s.dispose());

    const macminiId = insertMachine(s, { name: 'Ians-Mac-mini.local' });
    const twdevId = insertMachine(s, { name: 'tw-dev' });
    setMachineClaudeAccount(s, macminiId, 'signed-out');
    setMachineClaudeAccount(s, twdevId, 'signed-out');

    // Route session tasks to claude-code so Coordinator dispatch_task targets Claude.
    s.db
      .insert(routingRule)
      .values({
        id: 'rr-s124-session',
        teamId: s.team.id,
        use: 'session',
        provider: 'claude-code',
        modelId: 'claude-sonnet-4-6',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .onConflictDoUpdate({
        target: [routingRule.teamId, routingRule.use],
        set: { provider: 'claude-code', modelId: 'claude-sonnet-4-6', updatedAt: Date.now() },
      })
      .run();

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-s124',
      threadId: 'chief-s124',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
    expect(dispatchTool).toBeDefined();

    const rel1 = s.machineHub.subscribeMachine(s.team.id, macminiId, () => {});
    const rel2 = s.machineHub.subscribeMachine(s.team.id, twdevId, () => {});
    try {
      let caught: unknown;
      try {
        await dispatchTool!.invoke({ prompt: 'Run a Claude check' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpError);
      const httpErr = caught as HttpError;
      expect(httpErr.reason).toBe('no-signed-in-runner');
      expect(httpErr.fields?.vendor).toBe('claude');
      expect(httpErr.message).toMatch(/No online runner is signed in to Claude/i);
    } finally {
      rel1();
      rel2();
    }
  });
});
