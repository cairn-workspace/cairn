import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAcpOarRuntime, createHomeAcpRuntime } from '@cairn/oar-runtime';
import { acpProviderId, DOUBAO_ACP_AGENT_ID, type MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import pino from 'pino';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  loadTeamModelCatalog,
  resolveTeamModelEntry,
} from '../src/accounts/providers/model-catalog.js';
import { getModelSources, taskRunnableSources } from '../src/accounts/providers/providers.js';
import { listRoutingSettings } from '../src/accounts/providers/routing-rules.js';
import {
  chief,
  chiefMessage,
  chiefThread,
  machine as machineTable,
  project as projectTable,
  routingRule,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { machineRuntimeAvailable } from '../src/machines/runtime-availability.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { setCoordinatorWake } from '../src/runtime/coordinator/coordinator-context.js';
import { coordinatorRouteVerdict } from '../src/runtime/coordinator/coordinator-route.js';
import { startCoordinator } from '../src/runtime/coordinator/index.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { sendChiefMessage } from '../src/runtime/coordinator/service.js';
import {
  dispatchOarWorker,
  resolveOarWorkerRunner,
} from '../src/runtime/oar/oar-worker-dispatch.js';
import {
  harnessRuntimeForProvider,
  missingCapabilityItems,
  runnerVendorSignedIn,
  stepRuntimeFor,
} from '../src/runtime/tasks/dispatch-eligibility.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const silentLogger = pino({ level: 'silent' });
const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  setCoordinatorWake(() => {});
  while (disposables.length > 0) {
    const dispose = disposables.pop();
    if (dispose) await dispose();
  }
});

function writeFakeAcpAgentScript(dir: string, logPath: string): string {
  const scriptPath = join(dir, 'doubao-fake-acp.mjs');
  const lines = [
    "import { appendFileSync } from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    `const LOG = ${JSON.stringify(logPath)};`,
    "let activeModel = 'doubao-seed-2.0';",
    'let seq = 0;',
    'const log = (entry) => appendFileSync(LOG, JSON.stringify(entry) + "\\n");',
    'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'rl.on("line", (raw) => {',
    '  if (!raw.trim()) return;',
    '  const msg = JSON.parse(raw);',
    '  log({ method: msg.method, params: msg.params });',
    '  if (msg.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "doubao", version: "1.4.0" }, agentCapabilities: { loadSession: true } } });',
    '    return;',
    '  }',
    '  if (msg.method === "session/new") {',
    '    send({',
    '      jsonrpc: "2.0",',
    '      id: msg.id,',
    '      result: {',
    '        sessionId: "doubao-sess-" + (++seq),',
    '        models: {',
    '          currentModelId: activeModel,',
    '          availableModels: [',
    '            { id: "doubao-seed-2.0", name: "Doubao Seed 2.0" },',
    '            { id: "doubao-pro", name: "Doubao Pro" },',
    '            { id: "gemini-2.5", name: "Gemini 2.5" },',
    '          ],',
    '        },',
    '      },',
    '    });',
    '    return;',
    '  }',
    '  if (msg.method === "session/set_model") {',
    '    activeModel = msg.params?.modelId ?? activeModel;',
    '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
    '    return;',
    '  }',
    '  if (msg.method === "session/prompt") {',
    '    const sid = msg.params?.sessionId;',
    '    const promptText = Array.isArray(msg.params?.prompt) ? msg.params.prompt.map((b) => b?.text ?? "").join(" ") : "";',
    '    const text = promptText.includes("TRIGGER_MONTHLY_QUOTA")',
    '      ? "本月额度已用完。升级到标准套餐畅享更多额度。[升级正式订阅](https://www.doubao.com/member/subscription?source=cli)"',
    '      : promptText.includes("TRIGGER_FREE_QUOTA")',
    '        ? "近 7 天免费额度已用完，预计12月5日 04:20 恢复"',
    '        : promptText.includes("TRIGGER_QUOTA_PROSE")',
    '          ? "当本月额度已用完时，请检查账号套餐配置。"',
    '          : "reply:" + activeModel;',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "seen", title: "list_tasks", status: "completed" } } });',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
    '    return;',
    '  }',
    '});',
  ];
  writeFileSync(scriptPath, lines.join('\n'));
  return scriptPath;
}

function doubaoCapabilities(
  status: 'available' | 'unavailable' = 'available',
): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    ...(status === 'available'
      ? {
          accounts: {
            doubao: {
              activeAccountId: 'acct-doubao-1',
              accounts: [
                {
                  id: 'acct-doubao-1',
                  label: '豆包',
                  identity: 'ID 12345',
                  state: 'signed-in',
                  paused: false,
                },
              ],
              canSignIn: true,
            },
          },
        }
      : {
          accounts: {
            doubao: {
              activeAccountId: null,
              accounts: [],
              canSignIn: true,
            },
          },
        }),
    acp: {
      agents: [
        status === 'available'
          ? {
              id: DOUBAO_ACP_AGENT_ID,
              name: '豆包 (Doubao)',
              status: 'available',
              source: 'auto',
              version: '1.4.0',
              models: [
                {
                  id: 'doubao-seed-2.0',
                  name: 'Doubao Seed 2.0',
                  thinkingLevels: ['low', 'medium', 'high'],
                  thinkingDefault: 'medium',
                },
                { id: 'doubao-pro', name: 'Doubao Pro' },
              ],
            }
          : {
              id: DOUBAO_ACP_AGENT_ID,
              name: '豆包 (Doubao)',
              status: 'unavailable',
              source: 'auto',
              authState: 'not_logged_in',
              error: 'please log in',
            },
      ],
    },
  };
}

function seedChiefThread(s: TestServer, threadId: string, projectId: string | null = null) {
  const createdAt = nowMs();
  const chiefId = `chief-${s.user.id}-${s.team.id}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt,
    })
    .onConflictDoNothing()
    .run();
  if (projectId !== null) {
    s.db
      .insert(projectTable)
      .values({ id: projectId, name: `proj-${projectId}`, teamId: s.team.id })
      .onConflictDoNothing()
      .run();
  }
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId,
      title: 'Doubao Coordinator Thread',
      createdAt,
      updatedAt: createdAt,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: createdAt,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
}

describe('Doubao ACP catalog, worker dispatch, and Coordinator execution', () => {
  test('keeps models unique to each online Doubao account and routes only to a matching machine', () => {
    const s = bootServer({ claimHoldMs: 100 });
    disposables.push(() => s.dispose());
    const add = (name: string, online: boolean, ids: string[]) => {
      const id = insertMachine(s, { name });
      const capabilities = doubaoCapabilities();
      const agent = capabilities.acp!.agents[0]!;
      if (agent.status === 'available') agent.models = ids.map((id) => ({ id, name: id }));
      s.db
        .update(machineTable)
        .set({ online, lastSeenAt: nowMs(), capabilities })
        .where(eq(machineTable.id, id))
        .run();
      if (online) disposables.push(s.machineHub.subscribeMachine(s.team.id, id, () => {}));
      return id;
    };
    const a = add('mac-a', true, ['9', '5', '4']);
    const b = add('mac-b', true, ['9', 'seed-2-2-preview']);
    add('offline', false, ['old']);
    const options = [
      ...new Set(
        taskRunnableSources({ db: s.db }, s.team.id)
          .filter((src) => src.provider === 'acp:doubao')
          .flatMap((src) => src.models.map((m) => m.id)),
      ),
    ];
    expect.soft(options.sort()).toEqual(['4', '5', '9', 'seed-2-2-preview']);
    const deps = { db: s.db, machineHub: s.machineHub, teamId: s.team.id };
    const target = { runtime: 'acp' as const, model: 'doubao/seed-2-2-preview' };
    expect.soft(() => resolveOarWorkerRunner(deps, a, target)).toThrow(/seed-2-2-preview/);
    expect(resolveOarWorkerRunner(deps, undefined, target).id).toBe(b);
    expect(resolveOarWorkerRunner(deps, undefined, { ...target, model: 'doubao/4' }).id).toBe(a);
  });

  test('surfaces Doubao ACP in model-sources, model-catalog, registry extraPresets, and targets available ACP runner for workers', async () => {
    const s = bootServer({ claimHoldMs: 100 });
    disposables.push(() => s.dispose());
    const now = nowMs();

    expect(stepRuntimeFor('acp:doubao')).toBe('acp');
    expect(harnessRuntimeForProvider('acp:doubao')).toBe('acp');

    const badRunnerId = insertMachine(s, { name: 'runner-unavailable-doubao' });
    const goodRunnerId = insertMachine(s, { name: 'runner-available-doubao' });

    s.db
      .update(machineTable)
      .set({ online: true, lastSeenAt: now, capabilities: doubaoCapabilities('unavailable') })
      .where(eq(machineTable.id, badRunnerId))
      .run();
    s.db
      .update(machineTable)
      .set({ online: true, lastSeenAt: now, capabilities: doubaoCapabilities('available') })
      .where(eq(machineTable.id, goodRunnerId))
      .run();

    const goodEvents: unknown[] = [];
    const badEvents: unknown[] = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, badRunnerId, (e) => badEvents.push(e)),
    );
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, goodRunnerId, (e) => goodEvents.push(e)),
    );

    const badRow = s.db.select().from(machineTable).where(eq(machineTable.id, badRunnerId)).get()!;
    const goodRow = s.db
      .select()
      .from(machineTable)
      .where(eq(machineTable.id, goodRunnerId))
      .get()!;
    expect(runnerVendorSignedIn(badRow, 'acp')).toBe(false);
    expect(runnerVendorSignedIn(goodRow, 'acp')).toBe(true);
    expect(machineRuntimeAvailable(badRow, 'acp')).toBe(false);
    expect(machineRuntimeAvailable(goodRow, 'acp')).toBe(true);
    expect(missingCapabilityItems(goodRow, { models: ['doubao-seed-2.0'] }).models).toEqual([]);

    const sources = getModelSources({ db: s.db }, s.team.id).sources;
    const doubaoSource = sources.find((src) => src.provider === acpProviderId('doubao'));
    expect(doubaoSource).toMatchObject({
      runtime: 'acp',
      provider: 'acp:doubao',
      providerLabel: '豆包 (Doubao)',
      installed: true,
      runnable: true,
      machineId: goodRunnerId,
    });
    expect(
      taskRunnableSources({ db: s.db }, s.team.id).flatMap((src) =>
        src.models.map((m) => ({
          provider: src.provider ?? src.runtime,
          providerLabel: src.providerLabel,
          modelId: m.id,
          modelName: m.name,
        })),
      ),
    ).toContainEqual({
      provider: 'acp:doubao',
      providerLabel: '豆包 (Doubao)',
      modelId: 'doubao-seed-2.0',
      modelName: 'Doubao Seed 2.0',
    });

    const catalog = loadTeamModelCatalog(s.db, s.team.id);
    expect(resolveTeamModelEntry(catalog, 'acp:doubao/doubao-seed-2.0')).toMatchObject({
      provider: 'acp:doubao',
      providerLabel: '豆包 (Doubao)',
      modelId: 'doubao-seed-2.0',
      modelName: 'Doubao Seed 2.0',
      runtime: 'acp',
    });

    const selected = resolveOarWorkerRunner(
      { db: s.db, machineHub: s.machineHub, teamId: s.team.id },
      undefined,
      { runtime: 'acp', model: 'doubao/doubao-seed-2.0' },
    );
    expect(selected.id).toBe(goodRunnerId);
    expect(() =>
      resolveOarWorkerRunner(
        { db: s.db, machineHub: s.machineHub, teamId: s.team.id },
        badRunnerId,
        { runtime: 'acp', model: 'doubao/doubao-seed-2.0' },
      ),
    ).toThrow(/unavailable/i);

    const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      prompt: 'check codebase',
      clientMessageId: 'cm-doubao-1',
      routeOverrideModel: {
        provider: 'acp:doubao',
        modelId: 'doubao-seed-2.0',
        thinkingLevel: 'high',
      },
    });
    expect(dispatched.machineId).toBe(goodRunnerId);
    expect(badEvents).toHaveLength(0);
    const workerEvt = goodEvents.find((evt) => (evt as { type?: string }).type === 'oar.worker') as
      | { runtime?: string; model?: string; effort?: string }
      | undefined;
    expect(workerEvt).toMatchObject({
      runtime: 'acp',
      model: 'doubao/doubao-seed-2.0',
      effort: 'high',
    });

    s.db.update(machineTable).set({ online: false }).where(eq(machineTable.id, goodRunnerId)).run();
    const afterOffline = getModelSources({ db: s.db }, s.team.id).sources.find(
      (src) => src.provider === acpProviderId('doubao'),
    );
    expect(afterOffline?.runnable).toBe(false);
  });

  test('routes Coordinator default and explicit rules to acp:doubao, runs turns end-to-end, hot-switches models, and cold-reopens across ACP agents', async () => {
    const s = bootServer({ claimHoldMs: 100 });
    disposables.push(() => s.dispose());
    const now = nowMs();

    const mId = insertMachine(s, { name: 'runner-doubao-chief', kind: 'local' });
    s.db
      .update(machineTable)
      .set({ online: true, lastSeenAt: now, capabilities: doubaoCapabilities('available') })
      .where(eq(machineTable.id, mId))
      .run();

    const defaults = listRoutingSettings(s.db, s.team.id);
    expect(defaults.coordinatorDefault).toEqual({
      reason: 'acp',
      provider: 'acp:doubao',
      modelId: 'doubao-seed-2.0',
    });
    expect(coordinatorRouteVerdict(s.db, s.team.id)).toMatchObject({
      rule: { provider: 'acp:doubao', modelId: 'doubao-seed-2.0' },
    });

    s.db
      .insert(routingRule)
      .values({
        id: 'rule-coord-acp-bad',
        teamId: s.team.id,
        use: 'coordinator',
        provider: 'acp',
        modelId: 'default',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    expect(coordinatorRouteVerdict(s.db, s.team.id)).toMatchObject({
      refusal: 'rule-provider-missing',
    });

    s.db
      .update(routingRule)
      .set({ provider: 'acp:doubao', modelId: 'doubao-seed-2.0' })
      .where(eq(routingRule.id, 'rule-coord-acp-bad'))
      .run();
    expect(coordinatorRouteVerdict(s.db, s.team.id)).toMatchObject({
      rule: { provider: 'acp:doubao', modelId: 'doubao-seed-2.0' },
    });

    const dir = makeTestTempDir('acp-coord-run-');
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const acpHome = join(dir, 'acp-home');
    mkdirSync(acpHome, { recursive: true });
    const rpcLogDir = makeTestTempDir('acp-coord-rpc-log-');
    disposables.push(() => rmSync(rpcLogDir, { recursive: true, force: true }));
    const rpcLogPath = join(rpcLogDir, 'rpc.jsonl');
    const scriptPath = writeFakeAcpAgentScript(dir, rpcLogPath);
    writeFileSync(
      join(acpHome, 'acp.json'),
      JSON.stringify({
        agents: [
          { id: 'doubao', name: '豆包 (Doubao)', command: process.execPath, args: [scriptPath] },
          { id: 'gemini-acp', name: 'Gemini ACP', command: process.execPath, args: [scriptPath] },
        ],
      }),
    );

    const realAcpRuntime = createAcpOarRuntime(
      createHomeAcpRuntime(acpHome, { autoDetect: false }),
    );
    const registry = createCoordinatorRuntimeRegistry({ overrides: { acp: realAcpRuntime } });

    const coordThreadId = 'thread-doubao-coord-e2e';
    seedChiefThread(s, coordThreadId);
    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        box: s.secretBox,
        hub: s.hub,
        user: s.user,
        machineHub: s.machineHub,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: dir,
      },
      storageDir: join(dir, 'streams'),
      logger: silentLogger,
      oarRegistry: registry,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());
    setCoordinatorWake(coordinator.wake);

    sendChiefMessage({ db: s.db, hub: s.hub, user: s.user }, s.team.id, {
      threadId: coordThreadId,
      content: 'hello doubao',
    });
    await coordinator.idle();

    const coordMessages = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, coordThreadId))
      .all();
    const coordAssistant = coordMessages.find((m) => m.role === 'assistant');
    expect(coordAssistant).toBeDefined();
    expect(JSON.stringify(coordAssistant?.content)).toContain('reply:doubao-seed-2.0');

    const switchThreadId = 'thread-doubao-switch';
    seedChiefThread(s, switchThreadId, 'proj-doubao-switch');
    const supervisor = new OarCoordinatorSupervisor({
      db: s.db,
      store: oarStreamStoreOf(s),
      streamsDir: join(dir, 'supervisor-streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      hub: s.hub,
      user: s.user,
      box: s.secretBox,
      dataDir: dir,
      registry,
      loadAppendSystemPrompt: () => 'inline sys prompt check',
    });
    disposables.push(() => supervisor.disposeAll());

    const turn1 = await supervisor.runTurn({
      teamId: s.team.id,
      threadId: switchThreadId,
      kind: 'user',
      prompt: 'turn 1',
      runtime: 'acp',
      provider: 'acp:doubao',
      model: 'doubao/doubao-seed-2.0',
      cwd: dir,
    });
    expect(turn1.status).toBe('completed');
    expect(turn1.assistantText).toContain('reply:doubao-seed-2.0');

    const turn2 = await supervisor.runTurn({
      teamId: s.team.id,
      threadId: switchThreadId,
      kind: 'user',
      prompt: 'turn 2',
      runtime: 'acp',
      provider: 'acp:doubao',
      model: 'doubao/doubao-pro',
      cwd: dir,
    });
    expect(turn2.status).toBe('completed');
    expect(turn2.assistantText).toContain('reply:doubao-pro');

    expect(turn2.runEpoch).toBe(turn1.runEpoch);

    const otherAgent = await supervisor.runTurn({
      teamId: s.team.id,
      threadId: switchThreadId,
      kind: 'user',
      prompt: 'turn 3',
      runtime: 'acp',
      provider: 'acp:gemini-acp',
      model: 'gemini-2.5',
      cwd: dir,
    });
    expect(otherAgent.runEpoch).toBeGreaterThan(turn2.runEpoch);

    const quotaThreadId = 'thr-doubao-quota-9168';
    seedChiefThread(s, quotaThreadId, 'proj-doubao-quota');

    const monthlyTurn = await supervisor.runTurn({
      teamId: s.team.id,
      threadId: quotaThreadId,
      kind: 'user',
      prompt: 'TRIGGER_MONTHLY_QUOTA',
      runtime: 'acp',
      provider: 'acp:doubao',
      model: 'doubao/doubao-seed-2.0',
      cwd: dir,
    });
    expect(monthlyTurn.status).toBe('failed');
    expect(monthlyTurn.assistantText).toBe('');
    expect(monthlyTurn.error).toContain('quota');
    expect(monthlyTurn.error).toContain('本月额度已用完');

    const freeTurn = await supervisor.runTurn({
      teamId: s.team.id,
      threadId: quotaThreadId,
      kind: 'user',
      prompt: 'TRIGGER_FREE_QUOTA',
      runtime: 'acp',
      provider: 'acp:doubao',
      model: 'doubao/doubao-seed-2.0',
      cwd: dir,
    });
    expect(freeTurn.status).toBe('failed');
    expect(freeTurn.assistantText).toBe('');
    expect(freeTurn.error).toContain('quota');
    expect(freeTurn.error).toContain('预计12月5日 04:20 恢复');

    const proseTurn = await supervisor.runTurn({
      teamId: s.team.id,
      threadId: quotaThreadId,
      kind: 'user',
      prompt: 'TRIGGER_QUOTA_PROSE',
      runtime: 'acp',
      provider: 'acp:doubao',
      model: 'doubao/doubao-seed-2.0',
      cwd: dir,
    });
    expect(proseTurn.status).toBe('completed');
    expect(proseTurn.assistantText).toContain('当本月额度已用完时');
  }, 30_000);
});
