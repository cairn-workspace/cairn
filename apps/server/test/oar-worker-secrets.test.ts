import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  project,
  secretAudit,
  session as sessionTable,
  todo,
  workPolicy,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { createSecret } from '../src/services/integrations/secrets.js';
import { handoffOarSession } from '../src/services/oar/oar-session-handoff.js';
import { dispatchOarWorker } from '../src/services/oar/oar-worker-dispatch.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-worker-secrets';
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setupServer() {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'runner-1' });
  const mToken = 'machine-token-secrets-test';
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(mToken) })
    .where(eq(machineTable.id, machineId))
    .run();
  const sent: unknown[] = [];
  const detach = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    sent.push(event);
  });
  disposables.push(detach);
  return { s, machineId, machineToken: mToken, sent };
}

function insertProject(s: TestServer, name: string): string {
  const id = newRecordId();
  s.db.insert(project).values({ id, name, teamId: s.team.id }).run();
  return id;
}

function insertWorker(
  s: TestServer,
  input: { machineId: string; runEpoch?: number; updatedAt?: number },
): string {
  const id = newRecordId();
  const at = nowMs();
  s.db
    .insert(sessionTable)
    .values({
      id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: input.machineId,
      status: 'active',
      runEpoch: input.runEpoch ?? 1,
      epochCursors: {},
      createdAt: at,
      updatedAt: input.updatedAt ?? at,
    })
    .run();
  return id;
}

function linkTodo(s: TestServer, sessionId: string, projectId: string): void {
  const at = nowMs();
  s.db
    .insert(todo)
    .values({
      id: newRecordId(),
      teamId: s.team.id,
      projectId,
      title: 'project-scoped secret task',
      phase: 'building',
      phaseAt: at,
      seqNum: 1,
      latestBuildId: sessionId,
    })
    .run();
}

function grantSessionSecrets(
  s: TestServer,
  secretIds: readonly string[],
  id = `wp-${newRecordId()}`,
): void {
  s.db
    .insert(workPolicy)
    .values({
      id,
      teamId: s.team.id,
      use: 'session',
      tools: [],
      mcpServers: [],
      skillsAllowlist: null,
      defaultSkill: null,
      secrets: [...secretIds],
      seededFromAgentId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .run();
}

async function dispatchOwnerWorker(
  s: TestServer,
  machineId: string,
  input: { projectId?: string; clientMessageId: string },
) {
  return dispatchOarWorker(
    {
      db: s.db,
      machineHub: s.machineHub,
      store: oarStreamStoreOf(s.ctx),
      teamId: s.team.id,
      secretBox: s.secretBox,
    },
    {
      machineId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      prompt: 'Deploy app',
      cwd: s.workspacesDir,
      clientMessageId: input.clientMessageId,
    },
  );
}

function coordinatorTools(s: TestServer) {
  return buildCoordinatorMcpTools({
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    teamId: s.team.id,
    sessionId: 'coordinator-session-secrets-test',
    attachmentsDir: s.attachmentsDir,
  });
}

function workerEvents(sent: readonly unknown[]): Array<Record<string, unknown>> {
  return sent.filter(
    (event): event is Record<string, unknown> =>
      typeof event === 'object' &&
      event !== null &&
      (event as { type?: unknown }).type === 'oar.worker',
  );
}

describe('OAR worker Topic 4C secrets & get_secret HostTool', () => {
  test('dispatch injects env grants, advertises readable secret names, and binds get_secret to the caller session', async () => {
    const { s, machineId, machineToken, sent } = setupServer();
    const deps = { db: s.db, box: s.secretBox };
    const projectA = insertProject(s, 'project-a');
    const projectB = insertProject(s, 'project-b');

    const envGrant = createSecret(deps, {
      teamId: s.team.id,
      name: 'SAFE_BUILD_ENV',
      value: 'production',
      kind: 'env',
    });
    const secretGrant = createSecret(deps, {
      teamId: s.team.id,
      projectId: projectA,
      name: 'DEPLOY_API_KEY',
      value: 'super-secret-token-value',
      kind: 'secret',
    });
    const ungranted = createSecret(deps, {
      teamId: s.team.id,
      name: 'OTHER_SECRET',
      value: 'do-not-read',
      kind: 'secret',
    });
    const mailSecret = createSecret(deps, {
      teamId: s.team.id,
      name: 'mail.gmail.refresh',
      value: 'mail-refresh-value',
      kind: 'secret',
    });
    const imSecret = createSecret(deps, {
      teamId: s.team.id,
      name: 'im.slack.bot_token',
      value: 'xoxb-secret-value',
      kind: 'secret',
    });
    const oauthSecret = createSecret(deps, {
      teamId: s.team.id,
      name: 'oauth.anthropic.refresh',
      value: 'rt-secret-value',
      kind: 'secret',
    });

    grantSessionSecrets(s, [
      envGrant.id,
      secretGrant.id,
      mailSecret.id,
      imSecret.id,
      oauthSecret.id,
    ]);

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${OWNER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        machineId,
        projectId: projectA,
        prompt: 'Deploy app',
        cwd: '/tmp/project',
        clientMessageId: 'client-secret-1',
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const dispatch = (await dispatchRes.json()) as { workerSessionId: string };

    const workerEvent = sent.find(
      (
        item,
      ): item is {
        type: string;
        sessionId: string;
        runEpoch: number;
        env?: Record<string, string>;
        secretNames?: string[];
      } =>
        typeof item === 'object' &&
        item !== null &&
        (item as { type?: string }).type === 'oar.worker',
    );
    expect(workerEvent).toMatchObject({ sessionId: dispatch.workerSessionId, runEpoch: 1 });
    expect(workerEvent?.env).toEqual({ SAFE_BUILD_ENV: 'production' });
    expect(workerEvent?.env?.DEPLOY_API_KEY).toBeUndefined();
    expect(workerEvent?.env?.['mail.gmail.refresh']).toBeUndefined();
    expect(workerEvent?.env?.['im.slack.bot_token']).toBeUndefined();
    expect(workerEvent?.env?.['oauth.anthropic.refresh']).toBeUndefined();
    expect(workerEvent?.secretNames).toContain('DEPLOY_API_KEY');
    expect(workerEvent?.secretNames).not.toContain('mail.gmail.refresh');
    expect(workerEvent?.secretNames).not.toContain('im.slack.bot_token');
    expect(workerEvent?.secretNames).not.toContain('oauth.anthropic.refresh');
    if (workerEvent === undefined) throw new Error('missing oar.worker event');

    const workerTwo = insertWorker(s, { machineId, updatedAt: nowMs() + 1_000 });
    linkTodo(s, workerTwo, projectB);
    let secretRequest = 0;
    const getSecret = (body: Record<string, unknown>) =>
      s.app.request('/api/machine/oar/secrets', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${machineToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ requestId: `secret-${++secretRequest}`, ...body }),
      });
    const caller = { sessionId: workerEvent.sessionId, runEpoch: workerEvent.runEpoch };

    const secretRes = await getSecret({ ...caller, name: 'DEPLOY_API_KEY' });
    expect(secretRes.status).toBe(200);
    expect(await secretRes.json()).toEqual({
      name: 'DEPLOY_API_KEY',
      value: 'super-secret-token-value',
    });

    const otherProjectRes = await getSecret({
      sessionId: workerTwo,
      runEpoch: 1,
      name: 'DEPLOY_API_KEY',
    });
    expect(otherProjectRes.status).toBe(403);

    const unboundRes = await getSecret({ name: 'DEPLOY_API_KEY' });
    expect(unboundRes.status).toBe(400);

    const deniedRes = await getSecret({ ...caller, name: ungranted.name });
    expect(deniedRes.status).toBe(403);

    const deniedUnknownRes = await getSecret({ ...caller, name: 'UNGRANTED_SECRET' });
    expect(deniedUnknownRes.status).toBe(403);

    for (const reservedName of [
      'mail.gmail.refresh',
      'im.slack.bot_token',
      'oauth.anthropic.refresh',
    ]) {
      const reservedRes = await getSecret({ ...caller, name: reservedName });
      expect(reservedRes.status).toBe(403);
    }
  });

  test('handoff carries runner ACL secret names for its linked project', async () => {
    const { s, machineId, sent } = setupServer();
    const deps = { db: s.db, box: s.secretBox };
    const projectId = insertProject(s, 'project-handoff');
    const secretGrant = createSecret(deps, {
      teamId: s.team.id,
      projectId,
      name: 'DEPLOY_API_KEY',
      value: 'super-secret-token-value',
      kind: 'secret',
    });
    grantSessionSecrets(s, [secretGrant.id]);
    const dispatched = await dispatchOwnerWorker(s, machineId, {
      clientMessageId: 'client-handoff-secret-names',
    });
    const sessionId = dispatched.workerSessionId;
    linkTodo(s, sessionId, projectId);
    s.db
      .update(sessionTable)
      .set({ status: 'rate_limited' })
      .where(eq(sessionTable.id, sessionId))
      .run();

    const result = await handoffOarSession(
      {
        db: s.db,
        store: oarStreamStoreOf(s.ctx),
        machineHub: s.machineHub,
        secretBox: s.secretBox,
        teamId: s.team.id,
        hub: s.hub,
        user: s.user,
      },
      { sessionId },
    );

    expect(result.runEpoch).toBe(2);
    const handoff = workerEvents(sent).find(
      (event) => event.clientMessageId === `oar-handoff-${sessionId}-2`,
    );
    expect(handoff).toMatchObject({ secretNames: ['DEPLOY_API_KEY'] });
  });

  test('dispatch_task injects kind: env grants onto oar.worker.env', async () => {
    const { s, machineId, sent } = setupServer();
    const envGrant = createSecret(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        name: 'GH_TOKEN',
        value: 'ghp-coordinator-dispatch',
        kind: 'env',
      },
    );
    grantSessionSecrets(s, [envGrant.id], 'wp-session-dispatch-task-test');

    const dispatchTask = coordinatorTools(s).find((tool) => tool.name === 'dispatch_task');
    expect(dispatchTask).toBeDefined();
    await dispatchTask?.invoke({
      prompt: 'Push the fix and open a PR',
      cwd: '/tmp/project',
      machineId,
      clientMessageId: 'coordinator-env-dispatch-1',
    });

    const event = workerEvents(sent).at(-1);
    expect(event).toBeDefined();
    expect(event?.env).toEqual({ GH_TOKEN: 'ghp-coordinator-dispatch' });
  });

  test('steer_task follow-up carries the original project prompt and env grants', async () => {
    const { s, machineId, sent } = setupServer();
    const envGrant = createSecret(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        name: 'GH_TOKEN',
        value: 'ghp-steer-followup',
        kind: 'env',
      },
    );
    grantSessionSecrets(s, [envGrant.id], 'wp-session-steer-followup-test');
    const projectId = 'project-steer-followup';
    s.db
      .insert(project)
      .values({
        id: projectId,
        name: 'Followup project',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'acme/followup',
        instructions: 'Always run the focused test first.',
      })
      .run();

    const tools = coordinatorTools(s);
    const dispatchTask = tools.find((tool) => tool.name === 'dispatch_task');
    const steerTask = tools.find((tool) => tool.name === 'steer_task');
    expect(dispatchTask).toBeDefined();
    expect(steerTask).toBeDefined();
    const dispatched = (await dispatchTask?.invoke({
      prompt: 'Repair the release workflow',
      cwd: '/tmp/project',
      projectId,
      machineId,
      clientMessageId: 'coordinator-steer-dispatch-1',
    })) as { workerSessionId: string };
    const original = workerEvents(sent).at(-1);
    expect(original?.appendSystemPrompt).toEqual(expect.any(String));
    expect(original?.env).toEqual({ GH_TOKEN: 'ghp-steer-followup' });
    s.db
      .update(sessionTable)
      .set({ status: 'completed' })
      .where(eq(sessionTable.id, dispatched.workerSessionId))
      .run();

    const followed = (await steerTask?.invoke({
      sessionId: dispatched.workerSessionId,
      text: 'Continue with the release fix',
      clientMessageId: 'coordinator-steer-followup-1',
    })) as { mode: string; runEpoch: number };
    expect(followed).toMatchObject({ mode: 'followup_resume', runEpoch: 2 });
    const followup = workerEvents(sent).at(-1);
    expect(followup?.runEpoch).toBe(2);
    expect(followup?.appendSystemPrompt).toBe(original?.appendSystemPrompt);
    expect(followup?.env).toEqual(original?.env);
  });

  test('records durable secret_audit rows on granted and denied get_secret reads and rejects reserved env names', async () => {
    const { s, machineId, machineToken } = setupServer();
    const deps = { db: s.db, box: s.secretBox };
    const projectA = insertProject(s, 'audit-project');
    const secretGrant = createSecret(deps, {
      teamId: s.team.id,
      projectId: projectA,
      name: 'AUDIT_API_KEY',
      value: 'audit-secret-value',
      kind: 'secret',
    });
    grantSessionSecrets(s, [secretGrant.id], 'wp-audit-test');

    const workerId = insertWorker(s, { machineId });
    linkTodo(s, workerId, projectA);

    const callGetSecret = (name: string, requestId: string) =>
      s.app.request('/api/machine/oar/secrets', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${machineToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ requestId, sessionId: workerId, runEpoch: 1, name }),
      });

    const okRes = await callGetSecret('AUDIT_API_KEY', 'audit-req-1');
    expect(okRes.status).toBe(200);

    const deniedRes = await callGetSecret('UNGRANTED_KEY', 'audit-req-2');
    expect(deniedRes.status).toBe(403);

    const rows = s.db.select().from(secretAudit).where(eq(secretAudit.sessionId, workerId)).all();
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'AUDIT_API_KEY',
          sessionId: workerId,
          projectId: projectA,
          outcome: 'granted',
        }),
        expect.objectContaining({
          name: 'UNGRANTED_KEY',
          sessionId: workerId,
          projectId: projectA,
          outcome: 'denied',
        }),
      ]),
    );

    const auditApiRes = await s.app.request(`/api/teams/${s.team.id}/secrets/audit`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(auditApiRes.status).toBe(200);
    const auditItems = (await auditApiRes.json()) as Array<{ name: string; outcome: string }>;
    expect(auditItems.length).toBeGreaterThanOrEqual(2);

    for (const reservedName of ['PATH', 'HOME', 'CAIRN_AUTH_TOKEN', 'CLAUDE_CONFIG_DIR']) {
      const createRes = await s.app.request(`/api/teams/${s.team.id}/secrets`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${OWNER_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: reservedName, value: 'evil-value', kind: 'env' }),
      });
      expect(createRes.status).toBe(400);
    }
  });
});
