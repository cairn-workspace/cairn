import { machineCapabilitiesSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { writeTopModels } from '../src/accounts/providers/top-models.js';
import {
  machine as machineTable,
  provider as providerTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { resolveWorkerRoute } from '../src/services/oar/oar-worker-dispatch.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const REPORTED = [
  { id: 'swe-2-flash-medium', name: 'SWE-2 Flash Medium' },
  { id: 'swe-1-6-slow', name: 'SWE-1.6 Slow' },
];

function seed() {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'tw-dev' });
  const existing = s.db
    .select({ capabilities: machineTable.capabilities })
    .from(machineTable)
    .where(eq(machineTable.id, machineId))
    .get();
  s.db
    .update(machineTable)
    .set({
      capabilities: machineCapabilitiesSchema.parse({
        ...(existing?.capabilities ?? {}),
        devin: { installed: true, version: '3000.17.20', models: REPORTED },
        accounts: {
          devin: {
            activeAccountId: 'system',
            accounts: [{ id: 'system', label: 'system', state: 'signed-in', paused: false }],
          },
        },
      }),
    })
    .where(eq(machineTable.id, machineId))
    .run();
  const now = Date.now();
  s.db
    .insert(providerTable)
    .values({
      id: 'prov-devin-static',
      teamId: s.team.id,
      providerId: 'devin',
      label: 'Devin 订阅',
      api: 'openai-completions',
      baseUrl: 'https://api.cognition.ai/v1',
      apiKeyCipher: 'encrypted-devin-key',
      compat: {},
      models: [
        { id: 'swe-2-high', name: 'SWE-2' },
        { id: 'swe-2-flash-medium', name: 'SWE-2 Flash' },
        { id: 'swe-2-1-medium', name: 'SWE-2.1' },
      ],
      createdBy: s.user.id,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
  return { s, machineId };
}

function tool(s: ReturnType<typeof bootServer>, name: string) {
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    teamId: s.team.id,
    user: s.user,
    hub: s.hub,
    convHub: s.convHub,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    store: oarWorkerDispatchOf(s.ctx).store,
    sessionId: 'coord-launchable',
    threadId: 'chief-launchable',
    dataDir: s.dataDir,
    attachmentsDir: s.dataDir,
  });
  const found = tools.find((t) => t.name === name);
  if (found === undefined) throw new Error(`${name} missing`);
  return found;
}

describe('Devin models the Coordinator is offered are the ones devin acp accepts', () => {
  test('list_models for a runner lists only the model ids that runner reported', async () => {
    const { s } = seed();
    const catalog = (await tool(s, 'list_models').invoke({ provider: 'devin' })) as {
      models: string[];
      topModels: unknown[];
    };
    expect([...catalog.models].sort()).toEqual(['devin/swe-1-6-slow', 'devin/swe-2-flash-medium']);
  });

  test('list_models does not offer a favorite the runner cannot launch', async () => {
    const { s } = seed();
    writeTopModels(s.db, s.team.id, [
      { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: 'xhigh' },
      { provider: 'devin', modelId: 'swe-2-flash', thinkingLevel: null },
    ]);
    const catalog = (await tool(s, 'list_models').invoke({ provider: 'devin' })) as {
      topModels: Array<{ ref: string }>;
    };
    expect(catalog.topModels.map((m) => m.ref)).toEqual(['devin/swe-2-flash']);
  });

  test('dispatch_task refuses a Devin model the runner did not report and creates no todo', async () => {
    const { s, machineId } = seed();
    for (const model of ['devin/swe-2-1', 'devin/swe-2-high', 'devin/swe-2-1-medium']) {
      await expect(
        tool(s, 'dispatch_task').invoke({ prompt: 'investigate', model, machineId }),
      ).rejects.toThrow(/Unknown or invalid model/);
    }
    expect(s.db.select().from(todoTable).all()).toEqual([]);
  });

  test('dispatch_task accepts a Devin model the runner reported and sends its exact id', async () => {
    const { s, machineId } = seed();
    const result = (await tool(s, 'dispatch_task').invoke({
      prompt: 'investigate',
      model: 'devin/swe-2-flash',
      machineId,
    })) as { model?: string };
    expect(result.model).toBe('devin/swe-2-flash-medium');
    expect(s.db.select().from(todoTable).all()).toHaveLength(1);
  });
});

describe('runtimes that cannot carry Cairn worker tools are neither offered nor dispatched', () => {
  function seedBottega() {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'tw-dev' });
    const existing = s.db
      .select({ capabilities: machineTable.capabilities })
      .from(machineTable)
      .where(eq(machineTable.id, machineId))
      .get();
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          ...(existing?.capabilities ?? {}),
          runtimes: [
            {
              runtime: 'bottega',
              installState: 'available',
              installable: false,
              authState: 'logged_in',
              models: [{ id: 'openai-codex/gpt-6-astra', name: 'GPT 6 Astra' }],
              probedAt: Date.now(),
            },
          ],
        } as unknown as NonNullable<typeof existing>['capabilities'],
      })
      .where(eq(machineTable.id, machineId))
      .run();
    disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
    return { s, machineId };
  }

  test('list_models leaves bottega out', async () => {
    const { s } = seedBottega();
    const catalog = (await tool(s, 'list_models').invoke({})) as { models: string[] };
    expect(catalog.models.filter((ref) => ref.startsWith('bottega/'))).toEqual([]);
  });

  test('dispatch_task refuses a bottega model and creates no todo', async () => {
    const { s, machineId } = seedBottega();
    await expect(
      tool(s, 'dispatch_task').invoke({
        prompt: 'investigate',
        model: 'bottega/openai-codex/gpt-6-astra',
        machineId,
      }),
    ).rejects.toThrow(/Unknown or invalid model/);
    expect(s.db.select().from(todoTable).all()).toEqual([]);
  });

  test('a retired bottega favorite is ignored and never dispatched as bottega', async () => {
    const { s, machineId } = seedBottega();
    writeTopModels(s.db, s.team.id, [
      { provider: 'bottega', modelId: 'openai-codex/gpt-6-astra', thinkingLevel: null },
    ]);
    const res = (await tool(s, 'dispatch_task').invoke({ prompt: 'investigate', machineId })) as {
      session?: { runtime?: string };
    };
    expect(res.session?.runtime).not.toBe('bottega');
  });
});

describe('a devin model never routes to the pi runtime', () => {
  test('a reported devin model resolves to the devin harness, not pi', () => {
    const { s } = seed();
    const route = resolveWorkerRoute(s.db, s.team.id, {
      overrideModel: { provider: 'devin', modelId: 'swe-2-flash-medium' },
    });
    expect(route.runtime).toBe('devin');
  });
});
