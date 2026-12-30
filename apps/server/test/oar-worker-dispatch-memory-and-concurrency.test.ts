import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  team as teamTable,
} from '../src/db/schema.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-memory-concurrency';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setHardware(
  s: TestServer,
  machineId: string,
  hardware: {
    cpuCores: number;
    memoryTotalMb?: number;
    memoryAvailableMb: number;
    loadAvg1: number;
    diskFreeMb: number;
  },
): void {
  const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
  if (!row) throw new Error(`missing machine ${machineId}`);
  s.db
    .update(machineTable)
    .set({
      capabilities: {
        ...(row.capabilities ?? { mcpServers: [], skills: [] }),
        hardware,
      },
    })
    .where(eq(machineTable.id, machineId))
    .run();
}

function dispatch(s: TestServer, body: Record<string, unknown>) {
  return s.app.request('/api/oar/worker-sessions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${OWNER_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      prompt: 'Check memory and concurrency guards',
      cwd: '/tmp/project',
      ...body,
    }),
  });
}

describe('OAR worker dispatch memory and project concurrency guards', () => {
  test('auto-dispatch skips a runner under memory strain and chooses a healthy runner', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const strainedId = insertMachine(s, { name: 'runner-strained' });
    const healthyId = insertMachine(s, { name: 'runner-healthy' });
    setHardware(s, strainedId, {
      cpuCores: 8,
      memoryTotalMb: 16384,
      memoryAvailableMb: 800,
      loadAvg1: 1,
      diskFreeMb: 20_000,
    });
    setHardware(s, healthyId, {
      cpuCores: 8,
      memoryTotalMb: 16384,
      memoryAvailableMb: 8192,
      loadAvg1: 1,
      diskFreeMb: 20_000,
    });
    disposables.push(s.machineHub.subscribeMachine(s.team.id, strainedId, () => {}));
    disposables.push(s.machineHub.subscribeMachine(s.team.id, healthyId, () => {}));
    s.db
      .update(teamTable)
      .set({ defaultMachineId: strainedId })
      .where(eq(teamTable.id, s.team.id))
      .run();

    const res = await dispatch(s, { clientMessageId: 'mem-skip-1' });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { machineId: string };
    expect(json.machineId).toBe(healthyId);
  });

  test('auto-dispatch and explicit dispatch do not hard-block when the only runner has low estimated memory or high pressure', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const strainedId = insertMachine(s, { name: 'runner-swap-backed' });
    setHardware(s, strainedId, {
      cpuCores: 8,
      memoryTotalMb: 16384,
      memoryAvailableMb: 256,
      memoryPressure: 0.98,
      loadAvg1: 2,
      diskFreeMb: 20_000,
    } as {
      cpuCores: number;
      memoryTotalMb?: number;
      memoryAvailableMb: number;
      loadAvg1: number;
      diskFreeMb: number;
    });
    disposables.push(s.machineHub.subscribeMachine(s.team.id, strainedId, () => {}));

    const autoRes = await dispatch(s, { clientMessageId: 'mem-all-low-auto' });
    expect(autoRes.status).toBe(200);
    const autoJson = (await autoRes.json()) as { machineId: string };
    expect(autoJson.machineId).toBe(strainedId);

    const explicitRes = await dispatch(s, {
      machineId: strainedId,
      clientMessageId: 'mem-all-low-explicit',
    });
    expect(explicitRes.status).toBe(200);
    const explicitJson = (await explicitRes.json()) as { machineId: string };
    expect(explicitJson.machineId).toBe(strainedId);
  });

  test('dispatch enforces project.maxConcurrent and rejects with 409 project_max_concurrent', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-cap' });
    disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));

    const projectId = 'proj_cap_test_1';
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'CapProject',
        maxConcurrent: 1,
      })
      .run();

    const first = await dispatch(s, {
      machineId,
      projectId,
      clientMessageId: 'cap-1',
    });
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as { session: { id: string } };

    const second = await dispatch(s, {
      machineId,
      projectId,
      clientMessageId: 'cap-2',
    });
    expect(second.status).toBe(409);
    const secondJson = (await second.json()) as { reason?: string; error?: string };
    expect(secondJson.reason ?? secondJson.error).toContain('project_max_concurrent');

    s.db
      .update(sessionTable)
      .set({ status: 'completed' })
      .where(eq(sessionTable.id, firstJson.session.id))
      .run();

    const third = await dispatch(s, {
      machineId,
      projectId,
      clientMessageId: 'cap-3',
    });
    expect(third.status).toBe(200);
  });
});
