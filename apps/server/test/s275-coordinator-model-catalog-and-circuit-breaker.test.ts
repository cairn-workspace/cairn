import { type HarnessRuntime, machineCapabilitiesSchema, OAR_HARNESS_CATALOG } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_CORE_TOOL_NAMES,
} from '../src/services/coordinator/oar-coordinator-mcp.js';
import {
  dispatchOarWorker,
  isDeterministicDispatchError,
  recordDeterministicDispatchFailure,
} from '../src/services/oar/oar-worker-dispatch.js';
import {
  loadTeamModelCatalog,
  resolveTeamModelEntry,
} from '../src/services/providers/model-catalog.js';
import { resolveTopModelRef } from '../src/services/providers/top-models.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setupServerWithLiveModels() {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'tw-dev' });
  const now = Date.now();
  const runtimeEntries = (Object.keys(OAR_HARNESS_CATALOG) as HarnessRuntime[]).map((rt) => ({
    runtime: rt,
    installState: 'available' as const,
    installable: true,
    authState: 'logged_in' as const,
    models: [{ id: `${rt}-live-v1`, name: `${rt} Live V1` }],
    probedAt: now,
  }));
  const existing = s.db
    .select({ capabilities: machineTable.capabilities })
    .from(machineTable)
    .where(eq(machineTable.id, machineId))
    .get();
  s.db
    .update(machineTable)
    .set({
      claudeCodeReport: {
        installed: true,
        hostname: 'tw-dev',
        models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
      },
      capabilities: machineCapabilitiesSchema.parse({
        ...(existing?.capabilities ?? {}),
        mcpServers: [],
        skills: [],
        devin: {
          installed: true,
          models: [
            { id: 'swe-2.5', name: 'Devin SWE 2.5' },
            { id: 'swe-2.5-high', name: 'Devin SWE 2.5 High' },
          ],
        },
        antigravity: {
          installed: true,
          authenticated: true,
          models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
        runtimes: runtimeEntries,
        accounts: {
          devin: {
            activeAccountId: 'acct_healthy',
            accounts: [
              { id: 'acct_healthy', label: 'Teams Devin', state: 'signed-in', paused: false },
            ],
          },
          claude: {
            activeAccountId: 'acct_claude',
            accounts: [{ id: 'acct_claude', label: 'Claude', state: 'signed-in', paused: false }],
          },
          antigravity: {
            activeAccountId: 'acct_agy',
            accounts: [{ id: 'acct_agy', label: 'Agy', state: 'signed-in', paused: false }],
          },
        },
      }),
    })
    .where(eq(machineTable.id, machineId))
    .run();
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  disposables.push(release);
  return { s, machineId };
}

function makeCoordinatorTools(s: ReturnType<typeof bootServer>) {
  return buildCoordinatorMcpTools({
    db: s.db,
    teamId: s.team.id,
    user: s.user,
    hub: s.hub,
    convHub: s.convHub,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    store: oarWorkerDispatchOf(s.ctx).store,
    sessionId: 'coord-s275',
    threadId: 'chief-s275',
    dataDir: s.dataDir,
    attachmentsDir: s.dataDir,
  });
}

describe('s275: Coordinator live model catalog, pre-dispatch validation & circuit-breaker', () => {
  test('resolves reported names and providers for bare and qualified models from every harness', () => {
    const { s } = setupServerWithLiveModels();
    const catalog = loadTeamModelCatalog(s.db, s.team.id, { includeBuiltins: false });
    for (const runtime of Object.keys(OAR_HARNESS_CATALOG)) {
      const provider = runtime === 'claude' ? 'claude-code' : runtime;
      const modelId = `${runtime}-live-v1`;
      for (const ref of [modelId, `${provider}/${modelId}`]) {
        expect(resolveTeamModelEntry(catalog, ref)).toMatchObject({
          provider,
          modelId,
          modelName: `${runtime} Live V1`,
        });
      }
    }
  });

  test('loadTeamModelCatalog includes available ACP agent models and excludes unavailable agents', () => {
    const { s, machineId } = setupServerWithLiveModels();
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
          acp: {
            agents: [
              {
                id: 'doubao',
                name: '豆包 (Doubao)',
                status: 'available',
                models: [{ id: 'doubao-seed-2.0', name: 'Doubao Seed 2.0' }],
              },
              {
                id: 'offline-agent',
                name: 'Offline ACP',
                status: 'unavailable',
                error: 'not signed in',
              },
            ],
          },
        }),
      })
      .where(eq(machineTable.id, machineId))
      .run();
    const catalog = loadTeamModelCatalog(s.db, s.team.id, { includeBuiltins: false });
    expect(catalog.providers.has('acp:doubao')).toBe(true);
    expect(catalog.providers.has('acp:offline-agent')).toBe(false);
    expect(resolveTeamModelEntry(catalog, 'acp:doubao/doubao-seed-2.0')).toMatchObject({
      provider: 'acp:doubao',
      modelId: 'doubao-seed-2.0',
      modelName: 'Doubao Seed 2.0',
    });
  });

  test('(1) list_models is exposed as an L2 read-only Coordinator MCP tool returning live models', async () => {
    expect(COORDINATOR_CORE_TOOL_NAMES).not.toContain('list_models');
    const { s } = setupServerWithLiveModels();
    const tools = makeCoordinatorTools(s);
    const listModels = tools.find((t) => t.name === 'list_models');
    expect(listModels).toBeDefined();
    expect(listModels?.alwaysLoad).toBe(false);

    const devinResult = (await listModels!.invoke({ provider: 'devin' })) as {
      models: string[];
      sources: Array<{
        provider: string;
        runtime: string;
        models: Array<{ ref: string; id: string }>;
      }>;
    };
    expect(devinResult.models).toContain('devin/swe-2.5');
    expect(devinResult.models).not.toContain('devin/swe-2-1');
    expect(devinResult.sources.some((src) => src.runtime === 'devin')).toBe(true);
  });

  test('(2) dispatch_task & resolveTopModelRef reject guessed/invalid model IDs with HTTP 400 and exact valid model IDs across ALL 24 OAR harnesses', async () => {
    const { s, machineId } = setupServerWithLiveModels();
    const tools = makeCoordinatorTools(s);
    const dispatchTool = tools.find((t) => t.name === 'dispatch_task')!;

    let caught: unknown;
    try {
      await dispatchTool.invoke({
        prompt: 'fix bug with guessed devin model',
        model: 'devin/swe-2-1',
        machineId,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).status).toBe(400);
    expect((caught as HttpError).message).toContain('devin/swe-2.5');

    expect(resolveTopModelRef(s.db, s.team.id, 'devin/swe-2-1')).toBeNull();
    expect(resolveTopModelRef(s.db, s.team.id, 'devin/swe-2.5')).toEqual({
      provider: 'devin',
      modelId: 'swe-2.5',
    });

    for (const rt of Object.keys(OAR_HARNESS_CATALOG) as HarnessRuntime[]) {
      const providerKey = rt === 'claude' ? 'claude-code' : rt;
      const badRef = `${providerKey}/definitely-bogus-model-999`;
      expect(resolveTopModelRef(s.db, s.team.id, badRef)).toBeNull();
    }
  });

  test('(4a) dispatchOarWorker deduplicates identical in-flight Coordinator dispatches', async () => {
    const { s, machineId } = setupServerWithLiveModels();
    const deps = oarWorkerDispatchOf(s.ctx);
    const first = await dispatchOarWorker(deps, {
      prompt: 'Run the exact same task twice',
      parentChiefThreadId: 'chief-s275',
      machineId,
      routeOverrideModel: { provider: 'devin', modelId: 'swe-2.5' },
    });
    const second = await dispatchOarWorker(deps, {
      prompt: 'Run the exact same task twice',
      parentChiefThreadId: 'chief-s275',
      machineId,
      routeOverrideModel: { provider: 'devin', modelId: 'swe-2.5' },
    });
    expect(second.workerSessionId).toBe(first.workerSessionId);
  });

  test('(4b) deterministic validation / Invalid params circuit-breaker halts blind retry loops', async () => {
    expect(
      isDeterministicDispatchError(
        'session/set_config_option failed: Invalid params: unknown model',
      ),
    ).toBe(true);
    expect(isDeterministicDispatchError('ECONNRESET temporary network drop')).toBe(false);

    const { s, machineId } = setupServerWithLiveModels();
    const deps = oarWorkerDispatchOf(s.ctx);
    const first = await dispatchOarWorker(deps, {
      prompt: 'Retry loop test prompt',
      parentChiefThreadId: 'chief-s275',
      machineId,
      routeOverrideModel: { provider: 'devin', modelId: 'swe-2.5' },
    });
    await deps.store.updateSessionStatus({ sessionId: first.workerSessionId, status: 'failed' });
    recordDeterministicDispatchFailure({
      db: s.db,
      teamId: s.team.id,
      sessionId: first.workerSessionId,
      parentChiefThreadId: 'chief-s275',
      projectId: null,
      runtime: 'devin',
      model: 'swe-2.5',
      prompt: 'Retry loop test prompt',
      error: 'RPC error -32602: Invalid params in session/set_config_option',
    });

    await expect(
      dispatchOarWorker(deps, {
        prompt: 'Retry loop test prompt',
        parentChiefThreadId: 'chief-s275',
        machineId,
        routeOverrideModel: { provider: 'devin', modelId: 'swe-2.5' },
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
