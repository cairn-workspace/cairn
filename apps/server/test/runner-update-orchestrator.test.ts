import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { machine } from '../src/db/schema.js';
import { createRunnerUpdateOrchestrator } from '../src/services/machines/runner-update-orchestrator.js';
import { makeApp } from './helpers.js';

function insertRunner(
  app: ReturnType<typeof makeApp>,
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
  app.ctx.db
    .insert(machine)
    .values({
      id: opts.id,
      teamId: app.ctx.team.id,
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
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

describe('RunnerUpdateOrchestrator', () => {
  test('sequentially updates outdated online runners one at a time and advances on presence completion', () => {
    const app = makeApp();
    insertRunner(app, { id: 'm1', name: 'Runner One', version: '1.0.0' });
    insertRunner(app, { id: 'm2', name: 'Runner Two', version: '1.0.0' });
    insertRunner(app, { id: 'm3', name: 'Runner UpToDate', version: '2.0.0' });
    insertRunner(app, { id: 'm4', name: 'Runner Offline', online: false, version: '1.0.0' });
    insertRunner(app, {
      id: 'm5',
      name: 'Runner Unsupported',
      version: '1.0.0',
      supported: false,
      autoUpdateState: 'unsupported',
    });

    const sent: Array<{ machineId: string; event: unknown }> = [];
    const sendSpy = vi.spyOn(app.ctx.machineHub, 'sendToMachine').mockImplementation((id, ev) => {
      sent.push({ machineId: id, event: ev });
      return true;
    });
    vi.spyOn(app.ctx.machineHub, 'isConnected').mockImplementation((id) => id !== 'm4');

    const orch = createRunnerUpdateOrchestrator();
    const batch = orch.startUpdateAll(app.ctx, app.ctx.team.id, {
      targetVersion: '2.0.0',
      maxConcurrency: 1,
    });

    expect(batch.status).toBe('running');
    expect(batch.targetVersion).toBe('2.0.0');
    expect(batch.maxConcurrency).toBe(1);
    expect(batch.machines.find((m) => m.machineId === 'm1')?.status).toBe('downloading');
    expect(batch.machines.find((m) => m.machineId === 'm2')?.status).toBe('queued');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      machineId: 'm1',
      event: { type: 'runner.update', targetVersion: '2.0.0', updatePolicy: 'drain' },
    });
    expect(orch.getPendingUpdatePolicy('m1')).toBe('drain');
    expect(orch.getPendingUpdatePolicy('m2')).toBeUndefined();

    orch.onMachinePresence(app.ctx, 'm1', app.ctx.team.id, {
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
    const statusMid = orch.getTeamStatus(app.ctx, app.ctx.team.id, '2.0.0');
    expect(statusMid.activeBatch?.machines.find((m) => m.machineId === 'm1')).toMatchObject({
      status: 'waiting-idle',
      activeTaskCount: 2,
    });

    app.ctx.db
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
    orch.onMachinePresence(app.ctx, 'm1', app.ctx.team.id, {
      mcpServers: [],
      skills: [],
      runnerReleaseVersion: '2.0.0',
      runnerAutoUpdate: { supported: true, state: 'idle' },
    });

    expect(sent).toHaveLength(2);
    expect(sent[1]?.machineId).toBe('m2');
    expect(orch.getPendingUpdatePolicy('m1')).toBeUndefined();
    expect(orch.getPendingUpdatePolicy('m2')).toBe('drain');

    orch.onMachinePresence(app.ctx, 'm2', app.ctx.team.id, {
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

    const finalStatus = orch.getTeamStatus(app.ctx, app.ctx.team.id, '2.0.0');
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

  test('supports bounded maxConcurrency > 1', () => {
    const app = makeApp();
    insertRunner(app, { id: 'm1', name: 'R1', version: '1.0.0' });
    insertRunner(app, { id: 'm2', name: 'R2', version: '1.0.0' });
    insertRunner(app, { id: 'm3', name: 'R3', version: '1.0.0' });

    const sent: string[] = [];
    vi.spyOn(app.ctx.machineHub, 'sendToMachine').mockImplementation((id) => {
      sent.push(id);
      return true;
    });
    vi.spyOn(app.ctx.machineHub, 'isConnected').mockReturnValue(true);

    const orch = createRunnerUpdateOrchestrator();
    const batch = orch.startUpdateAll(app.ctx, app.ctx.team.id, {
      targetVersion: '2.0.0',
      maxConcurrency: 2,
    });

    expect(sent).toEqual(['m1', 'm2']);
    expect(batch.machines.find((m) => m.machineId === 'm3')?.status).toBe('queued');
  });
});
