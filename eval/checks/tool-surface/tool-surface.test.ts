import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COORDINATOR_CORE_TOOL_NAMES_SSOT,
  isCoordinatorToolAllowed,
  MACHINE_API_ROUTES,
  TOOL_NAMES,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { createOarHostTools } from '../../../apps/daemon/src/engine/cli-worker-tools.js';
import {
  attachment,
  chief,
  chiefMessage,
  chiefThread,
  schedule,
  session,
  todo,
} from '../../../apps/server/src/db/schema.js';
import { oarWorkerDispatchOf } from '../../../apps/server/src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../../../apps/server/src/services/coordinator/oar-coordinator-mcp.js';
import {
  bootServer,
  insertMachine,
  machineToken as issueMachineToken,
  postProject,
  req,
} from '../../../apps/server/test/helpers.js';
import { startHostToolsBridge } from '../../../packages/oar-runtime/src/index.js';

async function mcpRpc(
  socketPath: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  return await new Promise((resolve, reject) => {
    const sock = createConnection(socketPath);
    let buf = '';
    const onLine = (line: string) => {
      const msg = JSON.parse(line) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { code: number; message: string };
      };
      if (msg.id === 2) {
        sock.end();
        resolve(msg);
      }
    };
    sock.on('error', reject);
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line !== '') onLine(line);
        idx = buf.indexOf('\n');
      }
    });
    sock.on('connect', () => {
      sock.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'eval', version: '1.0' },
          },
        })}\n`,
      );
      sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method, params })}\n`);
    });
  });
}

function firstText(resp: { result?: Record<string, unknown> }): string {
  const content = resp.result?.content as Array<{ text?: string }> | undefined;
  return content?.[0]?.text ?? '';
}

describe('Tool Surface SSOT and parameter accuracy eval (real server + SQLite + MCP bridge)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  test('Coordinator MCP tools/list matches SSOT and watch/read_attachment/core tools execute over real HTTP MCP bridge', async () => {
    const s = bootServer();
    cleanups.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'eval-runner' });
    const machineToken = issueMachineToken(s, machineId);
    const now = Date.now();
    const projId = await postProject(s.app, 'eval-proj');
    const chiefId = 'chief-eval-surface';
    const threadId = 'thread-eval-surface';

    s.db
      .insert(chief)
      .values({ id: chiefId, teamId: s.team.id, userId: s.user.id, createdAt: now })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        teamId: s.team.id,
        userId: s.user.id,
        chiefId,
        projectId: projId,
        title: 'Eval Thread',
        sessionId: 'coord-eval-session',
        sessionOpenedAt: now,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const attId = 'atteval001';
    const storageKey = `${s.team.id}/${attId}.txt`;
    mkdirSync(join(s.dataDir, s.team.id), { recursive: true });
    writeFileSync(join(s.dataDir, storageKey), 'hello-from-real-attachment', 'utf8');
    s.db
      .insert(attachment)
      .values({
        id: attId,
        teamId: s.team.id,
        createdBy: s.user.id,
        grantId: 'grant-eval-001',
        scope: 'message',
        status: 'ready',
        fileName: 'note.txt',
        mimeType: 'text/plain',
        sizeBytes: 26,
        storageKey,
        createdAt: now,
      })
      .run();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'msg-eval-1',
        threadId,
        role: 'user',
        origin: 'user',
        content: `Inspect ![note.txt](attachment:${storageKey})`,
        createdAt: now,
      })
      .run();

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-eval-session',
      threadId,
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const bridge = await startHostToolsBridge({
      tools,
      directory: s.dataDir,
      sessionId: 'coord-eval-session',
    });
    cleanups.push(() => bridge.close());

    const listResp = await mcpRpc(bridge.socketPath, 'tools/list');
    const listedNames = ((listResp.result?.tools ?? []) as Array<{ name: string }>).map(
      (t) => t.name,
    );
    for (const reqName of COORDINATOR_CORE_TOOL_NAMES_SSOT) {
      expect(listedNames).toContain(reqName);
      expect(isCoordinatorToolAllowed(reqName)).toBe(true);
    }
    for (const bad of [
      'send_later',
      'subscribe_pr',
      'watch_url',
      'unwatch_url',
      'attach_file',
      'read_mention',
      'offer_app',
    ]) {
      expect(listedNames).not.toContain(bad);
    }

    const timerResp = await mcpRpc(bridge.socketPath, 'tools/call', {
      name: TOOL_NAMES.watch,
      arguments: {
        action: 'create',
        kind: 'timer',
        delaySeconds: 180,
        note: 'Follow up on staging deploy',
      },
    });
    expect(timerResp.result?.isError).not.toBe(true);
    const timerPayload = JSON.parse(firstText(timerResp)) as { id: string; kind: string };
    expect(timerPayload.kind).toBe('once');

    const prResp = await mcpRpc(bridge.socketPath, 'tools/call', {
      name: TOOL_NAMES.watch,
      arguments: {
        action: 'create',
        kind: 'pr',
        prNumber: 8494,
        repo: 'cairn-workspace/cairn',
        events: ['merged', 'review'],
        maxWakes: 3,
        debounceMs: 5000,
        note: 'Watch PR 8494',
      },
    });
    expect(prResp.result?.isError).not.toBe(true);
    const prPayload = JSON.parse(firstText(prResp)) as { id: string; kind: string };
    expect(prPayload.kind).toBe('event');

    const webhookResp = await mcpRpc(bridge.socketPath, 'tools/call', {
      name: TOOL_NAMES.watch,
      arguments: {
        action: 'create',
        kind: 'webhook',
        timeoutSeconds: 300,
        filter: { all: [{ path: 'state', equals: 'done' }] },
        note: 'Wait for release callback',
      },
    });
    expect(webhookResp.result?.isError).not.toBe(true);
    const webhookPayload = JSON.parse(firstText(webhookResp)) as {
      id: string;
      kind: string;
      webhookPath: string;
    };
    expect(webhookPayload.kind).toBe('webhook');
    expect(webhookPayload.webhookPath).toMatch(/^\/api\/webhook\/schedule\//);

    for (const watchId of [timerPayload.id, prPayload.id, webhookPayload.id]) {
      const cancelResp = await mcpRpc(bridge.socketPath, 'tools/call', {
        name: TOOL_NAMES.watch,
        arguments: { action: 'cancel', watchId },
      });
      expect(cancelResp.result?.isError).not.toBe(true);
      expect(s.db.select().from(schedule).where(eq(schedule.id, watchId)).get()).toBeUndefined();
    }

    const invalidWatch = await mcpRpc(bridge.socketPath, 'tools/call', {
      name: TOOL_NAMES.watch,
      arguments: { action: 'create', kind: 'pr' },
    });
    expect(invalidWatch.result?.isError).toBe(true);

    const readAttResp = await mcpRpc(bridge.socketPath, 'tools/call', {
      name: TOOL_NAMES.readAttachment,
      arguments: { attachmentId: attId },
    });
    expect(firstText(readAttResp)).toContain('hello-from-real-attachment');
    expect(readAttResp.result?.isError).not.toBe(true);

    const listModelsResp = await mcpRpc(bridge.socketPath, 'tools/call', {
      name: TOOL_NAMES.listModels,
      arguments: {},
    });
    expect(listModelsResp.result?.isError).not.toBe(true);

    const todoRes = await req(s.app, 'POST', `/api/projects/${projId}/todos`, {
      title: 'Worker Watch Eval',
      spec: 'Watch eval',
    });
    const { id: todoId } = (await todoRes.json()) as { id: string };
    const workerSessionId = `ws_${todoId}`;
    s.db
      .insert(session)
      .values({
        id: workerSessionId,
        teamId: s.team.id,
        machineId,
        kind: 'worker',
        runtime: 'acp',
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db.update(todo).set({ latestBuildId: workerSessionId }).where(eq(todo.id, todoId)).run();

    const workerCreateRes = await s.app.request(MACHINE_API_ROUTES.oarWatch, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${machineToken}` },
      body: JSON.stringify({
        sessionId: workerSessionId,
        runEpoch: 1,
        action: 'create',
        kind: 'timer',
        delaySeconds: 90,
        note: 'Worker timer wake',
      }),
    });
    expect(workerCreateRes.status).toBe(200);
    const workerCreated = (await workerCreateRes.json()) as { id: string; todoId: string };
    expect(workerCreated.todoId).toBe(todoId);

    const workerCancelRes = await s.app.request(MACHINE_API_ROUTES.oarWatch, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${machineToken}` },
      body: JSON.stringify({
        sessionId: workerSessionId,
        runEpoch: 1,
        action: 'cancel',
        watchId: workerCreated.id,
      }),
    });
    expect(workerCancelRes.status).toBe(200);
    expect(await workerCancelRes.json()).toEqual({ id: workerCreated.id, cancelled: true });

    const tmpDir = mkdtempSync(join(tmpdir(), 'cairn-eval-worker-surface-'));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const workerTools = createOarHostTools(
      { serverUrl: 'http://127.0.0.1:0', machineToken, machineId } as never,
      { homeDir: tmpDir, dataDir: tmpDir, worktreesDir: tmpDir, logsDir: tmpDir } as never,
      { sessionId: workerSessionId, runEpoch: 1, cwd: tmpDir, role: 'worker' } as never,
    );
    const workerNames = workerTools.map((t) => t.name);
    expect(workerNames).toContain(TOOL_NAMES.watch);
    expect(workerNames).toContain(TOOL_NAMES.readAttachment);
    expect(workerNames).toContain(TOOL_NAMES.attachFile);
    expect(workerNames).toContain(TOOL_NAMES.readMention);
    expect(workerNames).not.toContain('send_later');
    expect(workerNames).not.toContain('subscribe_pr');
    expect(workerNames).not.toContain('watch_url');
    expect(workerNames).not.toContain('unwatch_url');
  });
});
