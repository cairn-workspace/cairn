import { type MachineCapabilities, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable, session as sessionTable, team } from '../src/db/schema.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-idle-machine';
const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const CURRENT_RUNNER: MachineCapabilities = {
  mcpServers: [],
  skills: [],
  runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
};

function boot() {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  return s;
}

function runner(s: TestServer, name: string) {
  const id = insertMachine(s, { name });
  s.db
    .update(machineTable)
    .set({ capabilities: CURRENT_RUNNER })
    .where(eq(machineTable.id, id))
    .run();
  disposables.unshift(s.machineHub.subscribeMachine(s.team.id, id, () => {}));
  return id;
}

function makeDefault(s: TestServer, id: string) {
  s.db.update(team).set({ defaultMachineId: id }).where(eq(team.id, s.team.id)).run();
}

let sequence = 0;
async function dispatch(s: TestServer, body: Record<string, unknown> = {}): Promise<string> {
  sequence += 1;
  const response = await s.app.request('/api/oar/worker-sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: 'Inspect the repository',
      cwd: '/tmp/project',
      clientMessageId: `client-idle-${sequence}`,
      ...body,
    }),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { machineId: string }).machineId;
}

function setStatusOnMachine(
  s: TestServer,
  machineId: string,
  status: 'warm_idle' | 'waiting_question',
) {
  s.db.update(sessionTable).set({ status }).where(eq(sessionTable.machineId, machineId)).run();
}

describe('a fresh dispatch with no machine named prefers an idle runner', () => {
  test('the default machine is used while it has no running task', async () => {
    const s = boot();
    const mini = runner(s, 'a-mini');
    const dev = runner(s, 'b-dev');
    makeDefault(s, dev);
    expect(await dispatch(s)).toBe(dev);
    expect(mini).not.toBe(dev);
  });

  test('the default machine is skipped once it runs a task and another runner is idle', async () => {
    const s = boot();
    const mini = runner(s, 'a-mini');
    const dev = runner(s, 'b-dev');
    makeDefault(s, dev);
    expect(await dispatch(s)).toBe(dev);
    expect(await dispatch(s)).toBe(mini);
  });

  test('with every runner busy the least busy one wins and the default wins ties', async () => {
    const s = boot();
    const mini = runner(s, 'a-mini');
    const dev = runner(s, 'b-dev');
    makeDefault(s, dev);
    const placed = [await dispatch(s), await dispatch(s), await dispatch(s), await dispatch(s)];
    expect(placed).toEqual([dev, mini, dev, mini]);
  });

  test('tasks waiting on the owner or settled warm do not hold the machine', async () => {
    const s = boot();
    runner(s, 'a-mini');
    const dev = runner(s, 'b-dev');
    makeDefault(s, dev);
    expect(await dispatch(s)).toBe(dev);
    setStatusOnMachine(s, dev, 'waiting_question');
    expect(await dispatch(s)).toBe(dev);
    setStatusOnMachine(s, dev, 'warm_idle');
    expect(await dispatch(s)).toBe(dev);
  });

  test('a machine named by the caller wins even when it is busy', async () => {
    const s = boot();
    runner(s, 'a-mini');
    const dev = runner(s, 'b-dev');
    makeDefault(s, dev);
    expect(await dispatch(s)).toBe(dev);
    expect(await dispatch(s, { machineId: dev })).toBe(dev);
  });

  test('a machine switched off for auto-dispatched tasks is never picked by the idle rule', async () => {
    const s = boot();
    const macbook = runner(s, 'a-macbook');
    const mini = runner(s, 'b-mini');
    const dev = runner(s, 'c-dev');
    makeDefault(s, dev);
    s.db
      .update(machineTable)
      .set({ acceptsAutoDispatch: false })
      .where(eq(machineTable.id, macbook))
      .run();
    const placed = [await dispatch(s), await dispatch(s), await dispatch(s), await dispatch(s)];
    expect(placed).toEqual([dev, mini, dev, mini]);
    expect(await dispatch(s, { machineId: macbook })).toBe(macbook);
  });

  test('the switch is saved on the machine through the API and defaults to on', async () => {
    const s = boot();
    const mini = runner(s, 'a-mini');
    const read = () =>
      s.db.select().from(machineTable).where(eq(machineTable.id, mini)).get()?.acceptsAutoDispatch;
    expect(read()).toBe(true);
    const response = await s.app.request(`/api/machines/${mini}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ acceptsAutoDispatch: false }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ acceptsAutoDispatch: false });
    expect(read()).toBe(false);
  });
});
