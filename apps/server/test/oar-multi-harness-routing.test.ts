import { MIN_SUPPORTED_RUNNER_PROTOCOL } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  provider as providerTable,
  session as sessionTable,
  workPolicy,
} from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { createSecret } from '../src/services/integrations/secrets.js';
import { dispatchOarWorker } from '../src/services/oar/oar-worker-dispatch.js';
import { claudeCodeUsable, devinUsable } from '../src/services/tasks/dispatch-eligibility.js';
import { bootServer, insertMachine, seedTaskModel } from './helpers.js';

const OWNER_TOKEN = 'owner-token-multi-harness-routing';
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setupServer() {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'runner-route' });
  const sent: Array<Record<string, unknown>> = [];
  const detach = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    sent.push(event as unknown as Record<string, unknown>);
  });
  disposables.push(detach);
  return { s, machineId, sent };
}

function workerEvents(sent: readonly Record<string, unknown>[]) {
  return sent.filter((event) => event.type === 'oar.worker');
}

describe('OAR multi-harness direct host worker routing (s99)', () => {
  test('routes claude-code and codex directly to host claude/codex runtimes without requiring DB subscription rows or accountId', async () => {
    const { s, machineId, sent } = setupServer();
    seedTaskModel(s, { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });

    const claudeDispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId,
      prompt: 'Inspect the repository with host Claude',
      cwd: '/tmp/project',
      clientMessageId: 'route-claude-host-1',
    });

    const claudeEvent = workerEvents(sent).at(-1);
    expect(claudeEvent).toMatchObject({
      type: 'oar.worker',
      sessionId: claudeDispatched.workerSessionId,
      runtime: 'claude',
      model: 'claude-sonnet-5-5',
    });
    expect(claudeEvent?.accountId).toBeUndefined();
    const env = (claudeEvent?.env ?? {}) as Record<string, string>;
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();

    const row = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, claudeDispatched.workerSessionId))
      .get();
    expect(row?.runtime).toBe('claude');

    seedTaskModel(s, { provider: 'codex', modelId: 'gpt-5.3-codex' });
    const codexDispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId,
      prompt: 'Inspect with host Codex',
      cwd: '/tmp/project',
      clientMessageId: 'route-codex-host-1',
    });
    const codexEvent = workerEvents(sent).at(-1);
    expect(codexEvent).toMatchObject({
      type: 'oar.worker',
      sessionId: codexDispatched.workerSessionId,
      runtime: 'codex',
      model: 'gpt-5.3-codex',
    });
    expect(codexEvent?.accountId).toBeUndefined();
  });

  test('defaults to antigravity with no model or accountId when no session route is configured', async () => {
    const { s, machineId, sent } = setupServer();

    const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId,
      prompt: 'Default dispatch',
      cwd: '/tmp/project',
      clientMessageId: 'route-default-1',
    });

    const event = workerEvents(sent).at(-1);
    expect(event?.runtime).toBe('antigravity');
    expect(event?.model).toBeUndefined();
    expect(event?.accountId).toBeUndefined();
    const row = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, dispatched.workerSessionId))
      .get();
    expect(row?.runtime).toBe('antigravity');
  });

  test('routes anthropic provider to pi runtime with provider/modelId and merges pi agent dir under env grants', async () => {
    const { s, machineId, sent } = setupServer();
    s.db
      .insert(providerTable)
      .values({
        id: newRecordId(),
        teamId: s.team.id,
        providerId: 'anthropic',
        label: 'Anthropic',
        baseUrl: 'https://api.anthropic.com',
        api: 'anthropic-messages',
        apiKeyCipher: s.secretBox.seal('sk-ant-api-test-key'),
        models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
        authHeader: true,
        compat: {},
        createdBy: s.user.id,
        createdAt: nowMs(),
        updatedAt: nowMs(),
      })
      .run();
    const pathGrant = createSecret(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        name: 'PI_CODING_AGENT_DIR',
        value: '/custom/grant/pi-dir',
        kind: 'env',
      },
    );
    const benignGrant = createSecret(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        name: 'CUSTOM_WORKER_FLAG',
        value: 'enabled',
        kind: 'env',
      },
    );
    seedTaskModel(s, {
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      secrets: [pathGrant.id, benignGrant.id],
    });

    const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId,
      prompt: 'Run via pi',
      cwd: '/tmp/project',
      clientMessageId: 'route-pi-1',
    });
    expect(dispatched.session.runtime).toBe('pi');

    const event = workerEvents(sent).at(-1);
    expect(event).toMatchObject({
      runtime: 'pi',
      model: 'anthropic/claude-sonnet-4-6',
    });
    expect(event?.accountId).toBeUndefined();
    const env = event?.env as Record<string, string> | undefined;
    expect(env?.PI_CODING_AGENT_DIR).toBeUndefined();
    expect(env?.OAR_PI_AGENT_DIR).toBeUndefined();
    expect(env?.CUSTOM_WORKER_FLAG).toBe('enabled');
  });

  test('follow-up steer_task resume keeps original claude runtime and model directly on host without accountId', async () => {
    const { s, machineId, sent } = setupServer();
    seedTaskModel(s, { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      teamId: s.team.id,
      sessionId: 'coord-session-routing',
      attachmentsDir: s.attachmentsDir,
      dataDir: s.dataDir,
    });
    const dispatchTask = tools.find((tool) => tool.name === 'dispatch_task');
    const steerTask = tools.find((tool) => tool.name === 'steer_task');
    expect(dispatchTask).toBeDefined();
    expect(steerTask).toBeDefined();

    const dispatched = (await dispatchTask?.invoke({
      prompt: 'Start Claude work',
      cwd: '/tmp/project',
      machineId,
      clientMessageId: 'claude-resume-1',
    })) as { workerSessionId: string };

    s.db
      .update(sessionTable)
      .set({ status: 'completed' })
      .where(eq(sessionTable.id, dispatched.workerSessionId))
      .run();

    await steerTask?.invoke({
      sessionId: dispatched.workerSessionId,
      text: 'Continue the work',
      clientMessageId: 'claude-resume-2',
    });

    const resumeEvent = workerEvents(sent).at(-1);
    expect(resumeEvent).toMatchObject({
      sessionId: dispatched.workerSessionId,
      runEpoch: 2,
      runtime: 'claude',
      model: 'claude-sonnet-5-5',
    });
    expect(resumeEvent?.accountId).toBeUndefined();
  });

  test('explicit runtime override omits mismatched routed model and claudeCodeUsable/devinUsable reflect local machine availability directly', async () => {
    const { s, machineId, sent } = setupServer();
    seedTaskModel(s, { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });
    s.db.delete(workPolicy).where(eq(workPolicy.teamId, s.team.id)).run();

    await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId,
      prompt: 'Force antigravity',
      cwd: '/tmp/project',
      clientMessageId: 'route-override-1',
      runtime: 'antigravity',
    });

    const event = workerEvents(sent).at(-1);
    expect(event?.runtime).toBe('antigravity');
    expect(event?.model).toBeUndefined();
    expect(event?.accountId).toBeUndefined();

    s.db
      .update(machineTable)
      .set({
        online: true,
        claudeCodeReport: {
          installed: true,
          hostname: 'runner-route',
          models: [],
          auth: { state: 'logged-in' },
        },
        capabilities: {
          mcpServers: [],
          skills: [],
          devin: { installed: true },
          accounts: {
            claude: {
              activeAccountId: 'acct-claude-route',
              accounts: [
                { id: 'acct-claude-route', label: 'Claude', state: 'signed-in', paused: false },
              ],
            },
            devin: {
              activeAccountId: 'acct-devin-route',
              accounts: [
                { id: 'acct-devin-route', label: 'Devin', state: 'signed-in', paused: false },
              ],
            },
          },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    expect(claudeCodeUsable(s.db, s.team.id)).toBe(true);
    expect(devinUsable(s.db, s.team.id)).toBe(true);
  });

  test('picks the runner satisfying requiredCapabilities or reporting the routed runtime, refuses abort-unsupported with runtime_unsupported, and reports live runningSteps', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const runnerA = insertMachine(s, { name: 'runner-a' });
    const runnerB = insertMachine(s, { name: 'runner-b' });
    const sentA: Array<Record<string, unknown>> = [];
    const sentB: Array<Record<string, unknown>> = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, runnerA, (e) => {
        sentA.push(e as unknown as Record<string, unknown>);
      }),
    );
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, runnerB, (e) => {
        sentB.push(e as unknown as Record<string, unknown>);
      }),
    );

    s.db
      .update(machineTable)
      .set({
        online: true,
        capabilities: {
          runnerProtocolVersion: MIN_SUPPORTED_RUNNER_PROTOCOL,
          osPlatform: 'linux',
          mcpServers: [],
          skills: [],
          devin: { installed: false },
        },
      })
      .where(eq(machineTable.id, runnerA))
      .run();

    s.db
      .update(machineTable)
      .set({
        online: true,
        capabilities: {
          runnerProtocolVersion: MIN_SUPPORTED_RUNNER_PROTOCOL,
          osPlatform: 'darwin',
          mcpServers: ['linear'],
          skills: [],
          devin: { installed: true },
        },
      })
      .where(eq(machineTable.id, runnerB))
      .run();

    const picked = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      prompt: 'Run on capable runner',
      clientMessageId: 's50-cap-pick-1',
      runtime: 'devin',
      requiredCapabilities: { os: 'macos', mcpServers: ['linear'] },
    });
    expect(picked.machineId).toBe(runnerB);

    const machinesRes = await s.app.request(`/api/teams/${s.team.id}/machines`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(machinesRes.status).toBe(200);
    const machines = (await machinesRes.json()) as Array<{ id: string; runningSteps?: number }>;
    expect(machines.find((m) => m.id === runnerB)?.runningSteps).toBe(1);
    expect(machines.find((m) => m.id === runnerA)?.runningSteps).toBe(0);

    // Runner reporting abort unsupported for the routed runtime is refused with runtime_unsupported
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          runnerProtocolVersion: MIN_SUPPORTED_RUNNER_PROTOCOL,
          osPlatform: 'darwin',
          mcpServers: ['linear'],
          skills: [],
          harnesses: [
            {
              runtime: 'antigravity',
              version: '1.0.0',
              probedAt: nowMs(),
              operations: {
                open: 'supported',
                prompt: 'supported',
                stream: 'supported',
                abort: 'unsupported',
                dispose: 'supported',
                resume: 'supported',
                appendSystemPrompt: 'supported',
                replaceSystemPrompt: 'unsupported',
                stdioHostTools: 'supported',
                httpHostToolsWithCredentials: 'unsupported',
                installation: 'unprobed',
                login: 'unprobed',
                accountUsage: 'unprobed',
                upgrade: 'unprobed',
              },
            },
          ],
        },
      })
      .where(eq(machineTable.id, runnerB))
      .run();

    await expect(
      dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
        machineId: runnerB,
        prompt: 'Should refuse abort unsupported',
        clientMessageId: 's50-abort-unsupported-1',
        runtime: 'antigravity',
      }),
    ).rejects.toMatchObject({ status: 409, reason: 'runtime_unsupported' });
  });
});
