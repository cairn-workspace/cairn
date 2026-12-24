import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { machine, session } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { createRunnerUpdateOrchestrator } from '../src/services/machines/runner-update-orchestrator.js';
import { reconcileOarWorkerPresence } from '../src/services/oar/oar-worker-dispatch.js';
import { bootServer, req, type TestServer } from './helpers.js';

function makeServer(): TestServer {
  return bootServer();
}

function insertRunner(
  s: TestServer,
  opts: {
    id: string;
    name: string;
    online?: boolean;
    version: string;
    supported?: boolean;
    autoUpdateState?: 'idle' | 'unsupported' | 'rolled-back';
    failedVersion?: string;
  },
) {
  const now = Date.now();
  s.ctx.db
    .insert(machine)
    .values({
      id: opts.id,
      teamId: s.ctx.team.id,
      name: opts.name,
      kind: 'remote',
      online: opts.online ?? true,
      acceptsAutoDispatch: true,
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: 4,
        runnerReleaseVersion: opts.version,
        runnerAutoUpdate: {
          supported: opts.supported ?? true,
          state: opts.autoUpdateState ?? 'idle',
          ...(opts.failedVersion !== undefined ? { failedVersion: opts.failedVersion } : {}),
        },
      },
      lastSeenAt: now,
    })
    .run();
}

describe('RunnerUpdateOrchestrator', () => {
  test('sequentially updates outdated online runners one at a time and advances on presence completion', () => {
    const s = makeServer();
    insertRunner(s, { id: 'm1', name: 'Runner One', version: '1.0.0' });
    insertRunner(s, { id: 'm2', name: 'Runner Two', version: '1.0.0' });
    insertRunner(s, { id: 'm3', name: 'Runner UpToDate', version: '2.0.0' });
    insertRunner(s, { id: 'm4', name: 'Runner Offline', online: false, version: '1.0.0' });
    insertRunner(s, {
      id: 'm5',
      name: 'Runner Unsupported',
      version: '1.0.0',
      supported: false,
      autoUpdateState: 'unsupported',
    });

    const sent: Array<{ machineId: string; event: unknown }> = [];
    const sendSpy = vi.spyOn(s.ctx.machineHub, 'sendToMachine').mockImplementation((id, ev) => {
      sent.push({ machineId: id, event: ev });
      return true;
    });
    vi.spyOn(s.ctx.machineHub, 'isConnected').mockImplementation((id) => id !== 'm4');

    const orch = createRunnerUpdateOrchestrator();
    const batch = orch.startUpdateAll(s.ctx, s.ctx.team.id, {
      targetVersion: '2.0.0',
      maxConcurrency: 1,
    });

    expect(batch.status).toBe('running');
    expect(batch.machines.find((m) => m.machineId === 'm1')?.status).toBe('downloading');
    expect(batch.machines.find((m) => m.machineId === 'm2')?.status).toBe('queued');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      machineId: 'm1',
      event: { type: 'runner.update', targetVersion: '2.0.0', updatePolicy: 'drain' },
    });
    expect(orch.getPendingUpdatePolicy('m1')).toBe('drain');
    expect(orch.getPendingUpdatePolicy('m2')).toBeUndefined();

    orch.onMachinePresence(s.ctx, 'm1', s.ctx.team.id, {
      mcpServers: [],
      skills: [],
      runnerReleaseVersion: '1.0.0',
      runnerAutoUpdate: {
        supported: true,
        state: 'waiting-idle',
        targetVersion: '2.0.0',
        activeTaskCount: 2,
      },
    });
    const statusMid = orch.getTeamStatus(s.ctx, s.ctx.team.id, '2.0.0');
    expect(statusMid.activeBatch?.machines.find((m) => m.machineId === 'm1')).toMatchObject({
      status: 'waiting-idle',
      activeTaskCount: 2,
    });

    s.ctx.db
      .update(machine)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerReleaseVersion: '2.0.0',
          runnerAutoUpdate: { supported: true, state: 'idle' },
        },
      })
      .where(eq(machine.id, 'm1'))
      .run();
    orch.onMachinePresence(s.ctx, 'm1', s.ctx.team.id, {
      mcpServers: [],
      skills: [],
      runnerReleaseVersion: '2.0.0',
      runnerAutoUpdate: { supported: true, state: 'idle' },
    });

    expect(sent).toHaveLength(2);
    expect(sent[1]?.machineId).toBe('m2');
    expect(orch.getPendingUpdatePolicy('m1')).toBeUndefined();
    expect(orch.getPendingUpdatePolicy('m2')).toBe('drain');

    orch.onMachinePresence(s.ctx, 'm2', s.ctx.team.id, {
      mcpServers: [],
      skills: [],
      runnerReleaseVersion: '1.0.0',
      runnerAutoUpdate: {
        supported: true,
        state: 'rolled-back',
        reason: 'blocked',
        failedVersion: '2.0.0',
        restoredVersion: '1.0.0',
      },
    });

    const finalStatus = orch.getTeamStatus(s.ctx, s.ctx.team.id, '2.0.0');
    expect(finalStatus.activeBatch?.status).toBe('completed_with_errors');
    expect(finalStatus.activeBatch?.machines.find((m) => m.machineId === 'm1')?.status).toBe(
      'updated',
    );
    expect(finalStatus.activeBatch?.machines.find((m) => m.machineId === 'm2')).toMatchObject({
      status: 'rolled-back',
      reason: 'blocked',
      failedVersion: '2.0.0',
      restoredVersion: '1.0.0',
    });
    sendSpy.mockRestore();
  });

  test('supports bounded maxConcurrency > 1 and REST endpoints', async () => {
    const s = makeServer();
    insertRunner(s, { id: 'm1', name: 'R1', version: '1.0.0' });
    insertRunner(s, { id: 'm2', name: 'R2', version: '1.0.0' });
    insertRunner(s, { id: 'm3', name: 'R3', version: '1.0.0' });

    const sent: string[] = [];
    vi.spyOn(s.ctx.machineHub, 'sendToMachine').mockImplementation((id) => {
      sent.push(id);
      return true;
    });
    vi.spyOn(s.ctx.machineHub, 'isConnected').mockReturnValue(true);

    const res = await req(s.app, 'POST', `/api/teams/${s.ctx.team.id}/machines/runner-update-all`, {
      targetVersion: '2.0.0',
      maxConcurrency: 2,
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { machines: Array<{ machineId: string; status: string }> };
    expect(sent).toEqual(['m1', 'm2']);
    expect(body.machines.find((m) => m.machineId === 'm3')?.status).toBe('queued');

    const statusRes = await req(
      s.app,
      'GET',
      `/api/teams/${s.ctx.team.id}/machines/runner-update-all`,
    );
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as { activeBatch: { batchId: string } | null };
    expect(statusBody.activeBatch).not.toBeNull();

    const singleRes = await req(s.app, 'POST', '/api/machines/m3/runner-update', {
      targetVersion: '2.0.0',
      updatePolicy: 'drain',
    });
    expect(singleRes.status).toBe(202);
    const singleBody = (await singleRes.json()) as { status: string; updatePolicy: string };
    expect(singleBody.status).toBe('started');
    expect(singleBody.updatePolicy).toBe('drain');
  });

  test('reconcileOarWorkerPresence sets resumesTurn: true when recovering mid-turn worker after runner restart', () => {
    const s = makeServer();
    insertRunner(s, { id: 'm-restart', name: 'Restart Runner', version: '2.0.0' });
    const dispatchDeps = oarWorkerDispatchOf(s.ctx);
    const sessionId = 'sess-mid-turn-1';
    const now = Date.now();
    s.ctx.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.ctx.team.id,
        kind: 'worker',
        runtime: 'claude',
        machineId: 'm-restart',
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    dispatchDeps.store.writeSessionMetadata(sessionId, {
      prompt: 'continue implementing feature',
      projectId: null,
    });

    const dispatched: unknown[] = [];
    vi.spyOn(s.ctx.machineHub, 'isConnected').mockReturnValue(true);
    vi.spyOn(s.ctx.machineHub, 'sendToMachine').mockImplementation((_id, ev) => {
      dispatched.push(ev);
      return true;
    });

    reconcileOarWorkerPresence(dispatchDeps, {
      machineId: 'm-restart',
      bootId: 'boot-before',
      held: [{ sessionId, runEpoch: 1, phase: 'active' }],
    });
    expect(dispatched).toHaveLength(0);

    reconcileOarWorkerPresence(dispatchDeps, {
      machineId: 'm-restart',
      bootId: 'boot-after-swap',
      held: [],
    });

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      type: 'oar.worker',
      sessionId,
      runEpoch: 2,
      resumesTurn: true,
    });
  });
});
