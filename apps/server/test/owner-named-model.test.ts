import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, provider, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const FAST = '[Fast](model:gw/fast-model)';
const DEEP = '[Deep](model:gw/deep-model)';

async function rig(ownerText: string) {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'named-model-runner' });
  disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
  const added = await s.app.request(`/api/teams/${s.team.id}/providers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      providerId: 'gw',
      label: 'Gateway',
      baseUrl: 'https://gw.example.com/v1',
      api: 'openai-completions',
      authHeader: true,
      apiKey: 'sk-test-1234',
      models: [
        { id: 'fast-model', name: 'Fast' },
        { id: 'deep-model', name: 'Deep' },
      ],
    }),
  });
  expect(added.status).toBeLessThan(300);
  expect(s.db.select().from(provider).all()).toHaveLength(1);
  const threadId = 'chief-named-model';
  const at = nowMs();
  const chiefId = 'chief-owner';
  const owned = { userId: s.user.id, teamId: s.team.id, createdAt: at };
  s.db
    .insert(chief)
    .values({ id: chiefId, ...owned, watches: [], wakes: [] })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      ...owned,
      title: 'Named',
      sessionId: 'coord-session-named-model',
      sessionOpenedAt: at,
      updatedAt: at,
    })
    .run();
  s.db
    .insert(chiefMessage)
    .values({
      id: 'owner-1',
      threadId,
      role: 'user',
      origin: 'user',
      content: { kind: 'text', text: ownerText },
      createdAt: at,
    })
    .run();
  const tool = buildCoordinatorMcpTools({
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    hub: s.hub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-session-named-model',
    attachmentsDir: s.attachmentsDir,
    threadId,
    turnOwnerMessageIds: () => ['owner-1'],
  }).find((entry) => entry.name === 'dispatch_task');
  if (tool === undefined) throw new Error('dispatch_task is not offered');
  const dispatch = async (args: Record<string, unknown>) =>
    (await tool.invoke({ title: 'Fix the login redirect', machineId, ...args })) as Record<
      string,
      unknown
    >;
  const savedModelOf = (result: Record<string, unknown>) =>
    s.db
      .select()
      .from(todo)
      .where(eq(todo.id, String(result.todoId)))
      .get()?.routeOverride?.model;
  return { dispatch, savedModelOf };
}

describe('a model the owner names with @', () => {
  test('runs the task even when the Coordinator leaves it out or passes another one', async () => {
    const left = await rig(`${DEEP} 修一下登录后的跳转`);
    expect((await left.dispatch({})).model).toBe('gw/deep-model');
    const swapped = await rig(`${DEEP} 修一下登录后的跳转`);
    const result = await swapped.dispatch({ model: 'gw/fast-model' });
    expect(result.model).toBe('gw/deep-model');
    expect(swapped.savedModelOf(result)).toMatchObject({ provider: 'gw', modelId: 'deep-model' });
  });

  test('two of them take one task each', async () => {
    const r = await rig(`${FAST} 和 ${DEEP} 各做一版登录页`);
    await expect(r.dispatch({})).rejects.toThrow(/named 2 models.*gw\/fast-model, gw\/deep-model/);
    await expect(r.dispatch({ model: 'gw/other' })).rejects.toThrow(/named 2 models/);
    const first = await r.dispatch({ model: 'gw/fast-model' });
    const second = await r.dispatch({ model: 'gw/deep-model' });
    expect(first.model).toBe('gw/fast-model');
    expect(second.model).toBe('gw/deep-model');
    expect(second.todoId).not.toBe(first.todoId);
  });

  test('one that cannot run is reported, never replaced', async () => {
    const r = await rig('[Gone](model:gw/gone-model) 修一下登录后的跳转');
    await expect(r.dispatch({ model: 'gw/fast-model' })).rejects.toThrow(
      /asked for Gone .*never pick another/,
    );
  });

  test('stays with a task that is only written down', async () => {
    const r = await rig(`先记下来，${DEEP} 以后做`);
    const result = await r.dispatch({ start: false });
    expect(r.savedModelOf(result)).toMatchObject({ provider: 'gw', modelId: 'deep-model' });
  });

  test('without one the Coordinator still chooses', async () => {
    const r = await rig('用快的模型修一下登录后的跳转');
    expect((await r.dispatch({ model: 'gw/fast-model' })).model).toBe('gw/fast-model');
  });
});
