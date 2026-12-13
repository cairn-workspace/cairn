import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  actionProposal,
  chiefMessage,
  machine as machineTable,
  provider,
  routingRule,
  session as sessionTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import { askQuestionContentOf } from '../src/services/chief-question-store.js';
import { syncCoordinatorPiAgentDir } from '../src/services/oar-pi-agent-dir.js';
import {
  coordinatorPiProviderIds,
  resolveMeteredFallback,
} from '../src/services/oar-worker-dispatch.js';
import { quotaWaitForSession } from '../src/services/quota-wait.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-metered-key';
const OAUTH_TOKEN = ['oauth', 'fixture', 'codex'].join('-');
const METERED_KEY = ['sk', 'or', 'metered', 'fixture'].join('-');
const MODEL_ID = 'gpt-5-codex';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
}

function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function seedProviders(s: TestServer): void {
  s.db
    .insert(provider)
    .values([
      {
        id: 'prov-codex-subscription',
        teamId: s.team.id,
        kind: 'preset',
        providerId: 'openai-codex',
        label: 'Codex subscription',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        api: 'openai-responses',
        authHeader: true,
        compat: {},
        models: [{ id: MODEL_ID, name: 'GPT-5 Codex' }],
        apiKeyCipher: s.secretBox.seal(OAUTH_TOKEN),
        createdBy: s.user.id,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'prov-openrouter-metered',
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'openrouter',
        label: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [{ id: MODEL_ID, name: 'GPT-5 Codex' }],
        apiKeyCipher: s.secretBox.seal(METERED_KEY),
        createdBy: s.user.id,
        createdAt: 2,
        updatedAt: 2,
      },
    ])
    .run();
}

async function fetchCredentialAuth(
  s: TestServer,
  token: string,
  sessionId: string,
  runEpoch: number,
): Promise<Record<string, { type?: string; key?: string }>> {
  const res = await s.app.request('/api/machine/oar/credential', {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({ sessionId, runEpoch, requestId: `cred-${sessionId}-${runEpoch}` }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    piAgent?: { auth?: Record<string, { type?: string; key?: string }> };
  };
  return body.piAgent?.auth ?? {};
}

function readAuth(agentDir: string | undefined): Record<string, { type?: string; key?: string }> {
  if (agentDir === undefined) throw new Error('dispatch carried no PI_CODING_AGENT_DIR');
  return JSON.parse(readFileSync(join(agentDir, 'auth.json'), 'utf8')) as Record<
    string,
    { type?: string; key?: string }
  >;
}

function sessionRow(s: TestServer, sessionId: string) {
  return s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
}

function workerEvents(events: Array<Record<string, unknown>>) {
  return events.filter((event) => event.type === 'oar.worker');
}

async function ownerDispatch(s: TestServer, machineId: string) {
  return s.app.request('/api/oar/worker-sessions', {
    method: 'POST',
    headers: ownerHeaders(),
    body: JSON.stringify({
      machineId,
      prompt: 'Fix the failing build',
      cwd: '/tmp/metered-project',
      clientMessageId: 'metered-dispatch-1',
    }),
  });
}

async function appendQuotaError(s: TestServer, token: string, sessionId: string, runEpoch: number) {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      sessionId,
      runEpoch,
      records: [
        {
          oarSeq: 0,
          at: 1,
          kind: 'error',
          payload: {
            event: 'turn_ended',
            outcome: 'failed',
            failure: 'quota',
            reason: 'usage limit reached',
          },
        },
      ],
    }),
  });
}

describe('metered API key confirmation', () => {
  test('a quota error with only a metered key left parks a confirm-once card and redispatches on Allow', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'metered-runner' });
    const token = machineToken(s, machineId);
    seedProviders(s);
    s.db
      .insert(routingRule)
      .values({
        id: 'session-rule-metered',
        teamId: s.team.id,
        use: 'session',
        provider: 'openai-codex',
        modelId: MODEL_ID,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const events: Array<Record<string, unknown>> = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as Record<string, unknown>);
    });
    const hostDir = mkdtempSync(join(tmpdir(), 'cairn-metered-host-'));
    const previousHostDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = hostDir;
    try {
      const dispatched = await ownerDispatch(s, machineId);
      expect(dispatched.status).toBe(200);
      const body = (await dispatched.json()) as { session: { id: string; runEpoch: number } };
      const sessionId = body.session.id;

      const firstWorker = workerEvents(events)[0] as {
        model?: string;
        env?: Record<string, string>;
      };
      expect(firstWorker.model).toBe(`openai-codex/${MODEL_ID}`);
      expect(firstWorker.env?.PI_CODING_AGENT_DIR).toBeUndefined();
      expect(firstWorker.env?.OAR_PI_AGENT_DIR).toBeUndefined();
      const firstAuth = await fetchCredentialAuth(s, token, sessionId, body.session.runEpoch);
      expect(firstAuth['openai-codex']?.key).toBe(OAUTH_TOKEN);
      expect(firstAuth.openrouter).toBeUndefined();

      const appended = await appendQuotaError(s, token, sessionId, body.session.runEpoch);
      expect(appended.status).toBe(200);
      expect(sessionRow(s, sessionId)?.status).toBe('rate_limited');

      const proposal = s.db
        .select()
        .from(actionProposal)
        .where(eq(actionProposal.actionId, 'oar.metered-dispatch'))
        .get();
      expect(proposal).toMatchObject({ status: 'pending', targetId: sessionId });
      const cardRow = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `approval-${proposal?.id}`))
        .get();
      const card = askQuestionContentOf(cardRow?.content);
      expect(card?.status).toBe('pending');
      expect(card?.questions[0]?.question).toContain('openrouter');
      expect(card?.questions[0]?.question).toContain(MODEL_ID);
      expect(workerEvents(events)).toHaveLength(1);

      const option = card?.questions[0]?.options[0];
      expect(option).toBeDefined();
      const answered = await s.app.request(
        `/api/teams/${s.team.id}/chief/threads/${cardRow?.threadId}/questions/${cardRow?.id}/answer`,
        {
          method: 'POST',
          headers: ownerHeaders(),
          body: JSON.stringify({
            answers: [{ header: card?.questions[0]?.header, choices: [option?.label] }],
          }),
        },
      );
      expect(answered.status).toBe(200);
      expect(
        s.db
          .select()
          .from(actionProposal)
          .where(eq(actionProposal.id, proposal?.id ?? ''))
          .get()?.status,
      ).toBe('executed');

      const workers = workerEvents(events);
      expect(workers).toHaveLength(2);
      const second = workers[1] as {
        runEpoch?: number;
        runtime?: string;
        model?: string;
        env?: Record<string, string>;
      };
      expect(second).toMatchObject({
        runEpoch: 2,
        runtime: 'pi',
        model: `openrouter/${MODEL_ID}`,
      });
      expect(second.env?.PI_CODING_AGENT_DIR).toBeUndefined();
      expect(second.env?.OAR_PI_AGENT_DIR).toBeUndefined();
      const secondAuth = await fetchCredentialAuth(s, token, sessionId, 2);
      expect(secondAuth.openrouter).toEqual({ type: 'api_key', key: METERED_KEY });
      expect(sessionRow(s, sessionId)).toMatchObject({ status: 'opening', runEpoch: 2 });
      expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();
    } finally {
      release();
      if (previousHostDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousHostDir;
      rmSync(hostDir, { recursive: true, force: true });
    }
  });

  test('pi auth carries only the routed subscription key until the metered key is allowed', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    seedProviders(s);
    const root = mkdtempSync(join(tmpdir(), 'cairn-metered-auth-'));
    const hostDir = join(root, 'host-pi-agent');
    mkdirSync(hostDir, { recursive: true });
    const previousHostDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = hostDir;
    try {
      const subscriptionOnly = syncCoordinatorPiAgentDir({
        db: s.db,
        box: s.secretBox,
        dataDir: join(root, 'server-data'),
        teamId: s.team.id,
        allowedProviderIds: new Set(['openai-codex']),
      });
      const subscriptionAuth = readAuth(subscriptionOnly.PI_CODING_AGENT_DIR);
      expect(subscriptionAuth['openai-codex']).toEqual({ type: 'api_key', key: OAUTH_TOKEN });
      expect(subscriptionAuth.openrouter).toBeUndefined();

      const allowed = syncCoordinatorPiAgentDir({
        db: s.db,
        box: s.secretBox,
        dataDir: join(root, 'server-data'),
        teamId: s.team.id,
        allowedProviderIds: new Set(['openai-codex', 'openrouter']),
      });
      const allowedAuth = readAuth(allowed.PI_CODING_AGENT_DIR);
      expect(allowedAuth.openrouter).toEqual({ type: 'api_key', key: METERED_KEY });
    } finally {
      if (previousHostDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousHostDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a runner that is offline on Allow leaves the card pending and the session parked', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'metered-runner-offline' });
    const token = machineToken(s, machineId);
    seedProviders(s);
    s.db
      .insert(routingRule)
      .values({
        id: 'session-rule-offline',
        teamId: s.team.id,
        use: 'session',
        provider: 'openai-codex',
        modelId: MODEL_ID,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const events: Array<Record<string, unknown>> = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as Record<string, unknown>);
    });
    const hostDir = mkdtempSync(join(tmpdir(), 'cairn-metered-host-'));
    const previousHostDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = hostDir;
    try {
      const dispatched = await ownerDispatch(s, machineId);
      const body = (await dispatched.json()) as { session: { id: string; runEpoch: number } };
      const sessionId = body.session.id;
      await appendQuotaError(s, token, sessionId, body.session.runEpoch);
      const proposal = s.db
        .select()
        .from(actionProposal)
        .where(eq(actionProposal.actionId, 'oar.metered-dispatch'))
        .get();
      const cardRow = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `approval-${proposal?.id}`))
        .get();
      const card = askQuestionContentOf(cardRow?.content);
      const metaBefore = oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId)?.model;
      expect(metaBefore).toBe(`openai-codex/${MODEL_ID}`);
      release();
      const answered = await s.app.request(
        `/api/teams/${s.team.id}/chief/threads/${cardRow?.threadId}/questions/${cardRow?.id}/answer`,
        {
          method: 'POST',
          headers: ownerHeaders(),
          body: JSON.stringify({
            answers: [
              {
                header: card?.questions[0]?.header,
                choices: [card?.questions[0]?.options[0]?.label],
              },
            ],
          }),
        },
      );
      expect(answered.status).toBe(409);
      expect(
        s.db
          .select()
          .from(actionProposal)
          .where(eq(actionProposal.id, proposal?.id ?? ''))
          .get()?.status,
      ).toBe('pending');
      expect(sessionRow(s, sessionId)).toMatchObject({ status: 'rate_limited', runEpoch: 1 });
      expect(oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId)?.model).toBe(metaBefore);
    } finally {
      release();
      if (previousHostDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousHostDir;
      rmSync(hostDir, { recursive: true, force: true });
    }
  });

  test('the Coordinator and concurrent sessions never share a key set or host api keys', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    seedProviders(s);
    const root = mkdtempSync(join(tmpdir(), 'cairn-metered-iso-'));
    const hostDir = join(root, 'host-pi-agent');
    mkdirSync(hostDir, { recursive: true });
    writeFileSync(
      join(hostDir, 'auth.json'),
      JSON.stringify({ stray: { type: 'api_key', key: 'host-stray-key' } }),
    );
    writeFileSync(
      join(hostDir, 'models.json'),
      JSON.stringify({
        providers: {
          stray: { baseUrl: 'https://stray.test/v1', apiKey: 'host-stray-key', models: [] },
        },
      }),
    );
    const previousHostDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = hostDir;
    try {
      const dataDir = join(root, 'server-data');
      expect([...coordinatorPiProviderIds(s.db, s.team.id)]).toEqual(['openai-codex']);
      const metered = syncCoordinatorPiAgentDir({
        db: s.db,
        box: s.secretBox,
        dataDir,
        teamId: s.team.id,
        allowedProviderIds: new Set(['openai-codex', 'openrouter']),
      });
      const subscription = syncCoordinatorPiAgentDir({
        db: s.db,
        box: s.secretBox,
        dataDir,
        teamId: s.team.id,
        allowedProviderIds: coordinatorPiProviderIds(s.db, s.team.id),
      });
      expect(subscription.PI_CODING_AGENT_DIR).not.toBe(metered.PI_CODING_AGENT_DIR);
      expect(readAuth(metered.PI_CODING_AGENT_DIR).openrouter?.key).toBe(METERED_KEY);
      const subscriptionAuth = readAuth(subscription.PI_CODING_AGENT_DIR);
      expect(subscriptionAuth.openrouter).toBeUndefined();
      expect(subscriptionAuth.stray).toBeUndefined();
      const hostProviders = JSON.parse(
        readFileSync(join(subscription.PI_CODING_AGENT_DIR ?? '', 'models.json'), 'utf8'),
      ) as { providers: Record<string, { apiKey?: string }> };
      expect(hostProviders.providers.stray?.apiKey).toBeUndefined();
    } finally {
      if (previousHostDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousHostDir;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the Coordinator key set follows this turn's route, not worker routing rules", () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    seedProviders(s);
    for (const use of ['session', 'review'] as const) {
      s.db
        .insert(routingRule)
        .values({
          id: `worker-rule-${use}`,
          teamId: s.team.id,
          use,
          provider: 'openrouter',
          modelId: MODEL_ID,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
    }
    // Worker-only routes to a metered provider stay out of the Coordinator's keys.
    expect([...coordinatorPiProviderIds(s.db, s.team.id)]).toEqual(['openai-codex']);
    // A thread/project override that routes the Coordinator to the metered provider keeps its key.
    expect([...coordinatorPiProviderIds(s.db, s.team.id, 'openrouter')].sort()).toEqual([
      'openai-codex',
      'openrouter',
    ]);
    s.db
      .insert(routingRule)
      .values({
        id: 'coordinator-rule',
        teamId: s.team.id,
        use: 'coordinator',
        provider: 'openrouter',
        modelId: MODEL_ID,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    expect([...coordinatorPiProviderIds(s.db, s.team.id)].sort()).toEqual([
      'openai-codex',
      'openrouter',
    ]);
  });

  test('a signed-out subscription row does not hide the metered fallback', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    seedProviders(s);
    s.db
      .insert(provider)
      .values({
        id: 'prov-copilot-signed-out',
        teamId: s.team.id,
        kind: 'preset',
        providerId: 'github-copilot',
        label: 'Copilot',
        baseUrl: 'https://api.githubcopilot.com',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [{ id: MODEL_ID, name: 'GPT-5 Codex' }],
        apiKeyCipher: null,
        createdBy: s.user.id,
        createdAt: 3,
        updatedAt: 3,
      })
      .run();
    expect(
      resolveMeteredFallback(s.db, s.team.id, {
        runtime: 'pi',
        model: `openai-codex/${MODEL_ID}`,
        excludeProvider: 'openai-codex',
      }),
    ).toMatchObject({ provider: 'openrouter' });
  });
});
