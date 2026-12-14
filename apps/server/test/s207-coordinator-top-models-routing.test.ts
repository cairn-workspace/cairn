import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { machine as machineTable, provider, routingRule } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import {
  admitOrQueueHelper,
  COORDINATOR_HELPER_BOUNDARY_NOTE,
} from '../src/services/hierarchical-workers.js';
import { markModelDead } from '../src/services/model-liveness.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_CORE_TOOL_NAMES,
} from '../src/services/oar-coordinator-mcp.js';
import { defaultAppendSystemPromptLoader } from '../src/services/oar-coordinator-supervisor.js';
import { resolveWorkerRoute } from '../src/services/oar-worker-dispatch.js';
import { readTopModels, writeTopModels } from '../src/services/top-models.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function seedPiProvider(
  s: TestServer,
  providerId: string,
  modelIds: string[],
  opts: { keyed?: boolean } = {},
) {
  s.db
    .insert(provider)
    .values({
      id: `prov-${providerId}`,
      teamId: s.team.id,
      kind: providerId === 'openai-codex' ? 'preset' : 'custom',
      providerId,
      label: providerId,
      baseUrl: 'https://example.invalid/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: {},
      models: modelIds.map((id) => ({ id, name: id })),
      apiKeyCipher: opts.keyed === false ? null : s.secretBox.seal(`key-${providerId}`),
      createdBy: s.user.id,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

describe('s207 Coordinator & Worker routing via team_top_models (常用模型)', () => {
  it('selects #1 in team_top_models by default, falls through to #2 when #1 is unavailable, and falls back to Coordinator model when empty', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    seedPiProvider(s, 'anthropic-ultra', ['claude-sonnet-5-5']);
    seedPiProvider(s, 'openrouter', ['qwen-3-coder']);
    s.db
      .insert(routingRule)
      .values({
        id: 'rule-coord-s207',
        teamId: s.team.id,
        use: 'coordinator',
        provider: 'anthropic-ultra',
        modelId: 'claude-sonnet-5-5',
        createdAt: 1,
        updatedAt: 1,
      })
      .onConflictDoUpdate({
        target: routingRule.id,
        set: { provider: 'anthropic-ultra', modelId: 'claude-sonnet-5-5', updatedAt: 1 },
      })
      .run();

    // Seed a legacy hidden session rule to verify resolveWorkerRoute ignores it
    s.db
      .insert(routingRule)
      .values({
        id: 'rule-session-legacy-s207',
        teamId: s.team.id,
        use: 'session',
        provider: 'devin',
        modelId: 'swe-1.6',
        createdAt: 1,
        updatedAt: 1,
      })
      .onConflictDoNothing()
      .run();

    // Empty team_top_models falls back to Coordinator's model (not hidden session rule)
    writeTopModels(s.db, s.team.id, []);
    expect(resolveWorkerRoute(s.db, s.team.id)).toEqual({
      runtime: 'pi',
      model: 'anthropic-ultra/claude-sonnet-5-5',
    });

    // Ordered #1 -> #2 selection
    writeTopModels(s.db, s.team.id, [
      { provider: 'openrouter', modelId: 'qwen-3-coder', thinkingLevel: null },
      { provider: 'anthropic-ultra', modelId: 'claude-sonnet-5-5', thinkingLevel: null },
    ]);
    expect(resolveWorkerRoute(s.db, s.team.id)).toEqual({
      runtime: 'pi',
      model: 'openrouter/qwen-3-coder',
    });

    // When #1 is marked dead/unavailable, falls through to #2
    markModelDead(s.team.id, 'openrouter', 'qwen-3-coder');
    expect(resolveWorkerRoute(s.db, s.team.id)).toEqual({
      runtime: 'pi',
      model: 'anthropic-ultra/claude-sonnet-5-5',
    });
  });

  it('supports explicit dispatch_task(model) override, removes profile & list_profiles, and auto-adds named models to team_top_models', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    seedPiProvider(s, 'anthropic-ultra', ['claude-sonnet-5-5']);
    seedPiProvider(s, 'openrouter', ['qwen-3-coder']);
    writeTopModels(s.db, s.team.id, [
      { provider: 'anthropic-ultra', modelId: 'claude-sonnet-5-5', thinkingLevel: null },
    ]);

    const runnerId = insertMachine(s, {
      name: 's207-runner',
    });
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          runnerProtocolVersion: 5,
          harnesses: [
            {
              runtime: 'pi',
              operations: {
                open: 'supported',
                prompt: 'supported',
                stream: 'supported',
                abort: 'supported',
              },
            },
          ],
        },
      })
      .where(eq(machineTable.id, runnerId))
      .run();

    const sentEvents: unknown[] = [];
    const store = oarStreamStoreOf({ db: s.db, homeDir: s.homeDir });
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store,
      machineHub: {
        connectionId: () => 'conn-1',
        isConnected: (id) => id === runnerId,
        onDisconnect: () => () => {},
        sendToMachine: (_id, event) => {
          sentEvents.push(event);
          return true;
        },
      },
      secretBox: s.secretBox,
      teamId: s.team.id,
      sessionId: 'coord-s207',
      attachmentsDir: s.dataDir,
    });

    expect((COORDINATOR_CORE_TOOL_NAMES as readonly string[]).includes('list_profiles')).toBe(
      false,
    );
    expect(tools.some((t) => t.name === 'list_profiles')).toBe(false);

    const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
    expect(dispatchTool).toBeDefined();
    const schemaProps = (dispatchTool!.inputSchema as { properties: Record<string, unknown> })
      .properties;
    expect(schemaProps.model).toBeDefined();
    expect(schemaProps.profile).toBeUndefined();

    const res = (await dispatchTool!.invoke({
      title: 'Explicit model task',
      prompt: 'Run check with named model',
      model: 'openrouter/qwen-3-coder',
    })) as { workerSessionId: string; status: string };
    expect(res.workerSessionId).toBeTruthy();

    // Auto-added named model to team_top_models
    const updatedTop = readTopModels(s.db, s.team.id).models ?? [];
    expect(
      updatedTop.some((m) => m.provider === 'openrouter' && m.modelId === 'qwen-3-coder'),
    ).toBe(true);

    // Worker event carries the explicit model
    const workerEvent = sentEvents.find(
      (e) => typeof e === 'object' && e !== null && (e as { type?: string }).type === 'oar.worker',
    ) as { model?: string } | undefined;
    expect(workerEvent?.model).toBe('openrouter/qwen-3-coder');

    // Coordinator prompt injects 常用模型 and drops list_profiles
    const prompt = await defaultAppendSystemPromptLoader(s.db)({
      teamId: s.team.id,
      threadId: 'thread-s207',
      projectId: null,
    });
    expect(prompt).toContain('常用模型');
    expect(prompt).toContain('anthropic-ultra/claude-sonnet-5-5');
    expect(prompt).not.toContain('list_profiles');
    expect(COORDINATOR_HELPER_BOUNDARY_NOTE).not.toContain('list_profiles');
  });

  it('folds metered API-key approval into team_top_models membership and retires agent-profiles routes', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    writeTopModels(s.db, s.team.id, [
      { provider: 'openrouter', modelId: 'qwen-3-coder', thinkingLevel: null },
    ]);

    const runnerId = insertMachine(s, { name: 'm-1' });
    const store = oarStreamStoreOf({ db: s.db, homeDir: s.homeDir });
    const parent = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      machineId: runnerId,
    });

    // Unlisted metered model still requires confirmation
    const unlisted = admitOrQueueHelper(s.db, {
      teamId: s.team.id,
      parentSessionId: parent.session.id,
      machineId: runnerId,
      runtime: 'pi',
      workspaceMode: 'shared',
      maxRunningHelpers: 2,
      isMeteredApiKey: true,
      meteredApproved: false,
      model: 'openai/gpt-5',
    });
    expect(unlisted.outcome).toBe('rejected');
    if (unlisted.outcome === 'rejected') {
      expect(unlisted.code).toBe('needs_owner');
    }

    // Metered model in team_top_models is owner-approved
    const listed = admitOrQueueHelper(s.db, {
      teamId: s.team.id,
      parentSessionId: parent.session.id,
      machineId: runnerId,
      runtime: 'pi',
      workspaceMode: 'shared',
      maxRunningHelpers: 2,
      isMeteredApiKey: true,
      meteredApproved: false,
      model: 'openrouter/qwen-3-coder',
    });
    expect(listed.outcome).toBe('admitted');

    // Agent Profile HTTP routes are retired
    const routeRes = await s.app.request(`/api/teams/${s.team.id}/agent-profiles`, {
      method: 'GET',
      headers: { authorization: 'Bearer test-owner-token' },
    });
    expect(routeRes.status).toBe(404);
  });
});
