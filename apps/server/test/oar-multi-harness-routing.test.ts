import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  claudeSubscription,
  provider as providerTable,
  session as sessionTable,
  workPolicy,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { createClaudeSubscription } from '../src/services/claude-subscriptions.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import { dispatchOarWorker } from '../src/services/oar-worker-dispatch.js';
import { createSecret } from '../src/services/secrets.js';
import { bootServer, insertMachine, seedSessionRoute, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-multi-harness-routing';
const CLAUDE_TOKEN_A = 'sk-ant-oat01-routing-test-token-alpha-11111111111111111111111111111111111';
const CLAUDE_TOKEN_B = 'sk-ant-oat01-routing-test-token-bravo-22222222222222222222222222222222222';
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

function enableSubscriptionDirectly(s: TestServer, id: string): void {
  s.db
    .update(claudeSubscription)
    .set({ enabledAt: null })
    .where(eq(claudeSubscription.teamId, s.team.id))
    .run();
  s.db
    .update(claudeSubscription)
    .set({ enabledAt: nowMs() })
    .where(eq(claudeSubscription.id, id))
    .run();
}

describe('OAR multi-harness worker routing', () => {
  test('routes claude-code session route to claude runtime with accountId and never puts token in event.env', async () => {
    const { s, machineId, sent } = setupServer();
    const sub = createClaudeSubscription({ db: s.db, box: s.secretBox }, s.team.id, {
      label: 'Claude Primary',
      token: CLAUDE_TOKEN_A,
    });
    seedSessionRoute(s, { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });

    const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId,
      prompt: 'Inspect the repository',
      cwd: '/tmp/project',
      clientMessageId: 'route-claude-1',
    });

    const event = workerEvents(sent).at(-1);
    expect(event).toMatchObject({
      type: 'oar.worker',
      sessionId: dispatched.workerSessionId,
      runtime: 'claude',
      model: 'claude-sonnet-5-5',
      accountId: sub.id,
    });
    const env = (event?.env ?? {}) as Record<string, string>;
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(Object.values(env)).not.toContain(CLAUDE_TOKEN_A);

    const row = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, dispatched.workerSessionId))
      .get();
    expect(row?.runtime).toBe('claude');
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
    const grant = createSecret(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        name: 'PI_CODING_AGENT_DIR',
        value: '/custom/grant/pi-dir',
        kind: 'env',
      },
    );
    seedSessionRoute(s, {
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      secrets: [grant.id],
    });

    const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      machineId,
      prompt: 'Run via pi',
      cwd: '/tmp/project',
      clientMessageId: 'route-pi-1',
    });

    const event = workerEvents(sent).at(-1);
    expect(event).toMatchObject({
      runtime: 'pi',
      model: 'anthropic/claude-sonnet-4-6',
    });
    expect(event?.accountId).toBeUndefined();
    const env = event?.env as Record<string, string> | undefined;
    expect(env?.PI_CODING_AGENT_DIR).toBe('/custom/grant/pi-dir');
    expect(env?.OAR_PI_AGENT_DIR).toContain('pi-agent');

    const row = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, dispatched.workerSessionId))
      .get();
    expect(row?.runtime).toBe('pi');
  });

  test('claude route without an enabled subscription throws HttpError 409 and creates no session row', async () => {
    const { s, machineId, sent } = setupServer();
    seedSessionRoute(s, { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });

    let caught: unknown;
    try {
      await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
        machineId,
        prompt: 'Should refuse',
        cwd: '/tmp/project',
        clientMessageId: 'route-claude-no-sub',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HttpError);
    expect(caught).toMatchObject({
      status: 409,
      message: 'No enabled Claude subscription for this team.',
    });
    expect(sent).toEqual([]);
    expect(s.db.select().from(sessionTable).all()).toEqual([]);
  });

  test('follow-up resume keeps original accountId even after the team enables a different Claude subscription', async () => {
    const { s, machineId, sent } = setupServer();
    const subA = createClaudeSubscription({ db: s.db, box: s.secretBox }, s.team.id, {
      label: 'Claude Alpha',
      token: CLAUDE_TOKEN_A,
    });
    const subB = createClaudeSubscription({ db: s.db, box: s.secretBox }, s.team.id, {
      label: 'Claude Bravo',
      token: CLAUDE_TOKEN_B,
    });
    enableSubscriptionDirectly(s, subA.id);
    seedSessionRoute(s, { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });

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

    const firstEvent = workerEvents(sent).at(-1);
    expect(firstEvent).toMatchObject({
      runtime: 'claude',
      model: 'claude-sonnet-5-5',
      accountId: subA.id,
    });

    s.db
      .update(sessionTable)
      .set({ status: 'completed' })
      .where(eq(sessionTable.id, dispatched.workerSessionId))
      .run();
    enableSubscriptionDirectly(s, subB.id);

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
      accountId: subA.id,
    });
    const env = (resumeEvent?.env ?? {}) as Record<string, string>;
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(Object.values(env)).not.toContain(CLAUDE_TOKEN_A);
    expect(Object.values(env)).not.toContain(CLAUDE_TOKEN_B);
  });

  test('explicit runtime override omits mismatched routed model', async () => {
    const { s, machineId, sent } = setupServer();
    seedSessionRoute(s, { provider: 'claude-code', modelId: 'claude-sonnet-5-5' });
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
  });
});
