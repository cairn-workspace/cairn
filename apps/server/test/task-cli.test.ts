import { mkdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { ASK_USER_QUESTION_KIND, OAR_SESSION_PREFIX } from '@cairn/shared';
import { runTaskCliCommand } from '@cairn/shared/task-cli';
import { serve } from '@hono/node-server';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  build,
  chief,
  chiefMessage,
  chiefThread,
  message,
  session,
  todo,
} from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { bootServer, insertMachine, seedRoute } from './helpers.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) releaseTestTempDir(dir);
  }
});

async function startLiveServer() {
  const homeDir = tempDir('task-cli-home-');
  const dataDir = join(homeDir, 'server');
  mkdirSync(dataDir, { recursive: true });
  const authToken = 't'.repeat(64);
  const s = bootServer({ homeDir, dataDir, authToken });
  seedRoute(s, 'coordinator');
  const machineId = insertMachine(s, { name: 'local-runner', kind: 'local' });
  const unsubMachine = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  cleanups.push(unsubMachine);
  const server = serve({
    fetch: s.app.fetch,
    hostname: '127.0.0.1',
    port: 0,
  });
  await new Promise<void>((resolve) => {
    if (server.listening) resolve();
    else server.once('listening', () => resolve());
  });
  cleanups.push(async () => {
    if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address() as AddressInfo;
  const host = `127.0.0.1:${addr.port}`;
  return { s, host, authToken, homeDir };
}

async function runCli(
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd?: string; stdin?: Readable; stdinIsTty?: boolean },
) {
  let stdout = '';
  let stderr = '';
  const code = await runTaskCliCommand(args, {
    command: 'cairn',
    env: opts.env,
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
    ...(opts.stdinIsTty !== undefined ? { stdinIsTty: opts.stdinIsTty } : {}),
    writeOut: (text) => {
      stdout += text;
    },
    writeErr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

describe('Paseo-aligned task CLI end-to-end against live Cairn server', () => {
  test('run --output-schema, wait --json, ls --json, send, status --json, and open --json work end-to-end', async () => {
    const { s, host, authToken } = await startLiveServer();
    const env: NodeJS.ProcessEnv = { CAIRN_TOKEN: authToken };
    const projDir = tempDir('task-cli-proj-');
    const initOpen = await runCli(
      ['--host', host, 'open', projDir, '--name', 'cli-demo', '--json'],
      { env },
    );
    expect(initOpen.code, initOpen.stderr).toBe(0);
    const projectId = (JSON.parse(initOpen.stdout) as { project: { id: string } }).project.id;

    const statusRes = await runCli(['--host', host, 'status', '--json'], { env });
    expect(statusRes.code, statusRes.stderr).toBe(0);
    expect(JSON.parse(statusRes.stdout)).toMatchObject({ ok: true, transport: 'http' });

    const runRes = await runCli(
      [
        '--host',
        host,
        'run',
        '--workspace',
        projectId,
        '--title',
        'Eval task',
        '--no-wait',
        '--json',
        'Check build status',
      ],
      { env },
    );
    expect(runRes.code, runRes.stderr).toBe(0);
    const created = JSON.parse(runRes.stdout) as {
      ok: boolean;
      taskId: string;
      todo: { conversationId: string };
    };
    expect(created.ok).toBe(true);
    expect(created.taskId).toBeTruthy();

    const lsRes = await runCli(['--host', host, 'ls', '--json'], { env });
    expect(lsRes.code, lsRes.stderr).toBe(0);
    const listed = JSON.parse(lsRes.stdout) as { tasks: Array<{ id: string }> };
    expect(listed.tasks.some((item) => item.id === created.taskId)).toBe(true);

    const convId = newRecordId();
    s.db
      .insert(build)
      .values({
        id: convId,
        todoId: created.taskId,
        withPlan: false,
        prevPhase: 'todo',
        triggerSource: 'user',
        createdAt: nowMs(),
      })
      .run();
    s.db
      .update(todo)
      .set({ phase: 'building', latestBuildId: convId })
      .where(eq(todo.id, created.taskId))
      .run();
    const sendRes = await runCli(
      ['--host', host, 'send', created.taskId, 'Please include score', '--json'],
      {
        env,
      },
    );
    expect(sendRes.code, sendRes.stdout + sendRes.stderr).toBe(0);
    expect(JSON.parse(sendRes.stdout)).toMatchObject({ ok: true, todoId: created.taskId });

    s.db
      .insert(message)
      .values({
        id: newRecordId(),
        conversationId: convId,
        role: 'assistant',
        content: '{"verdict":"pass","score":98}',
        actor: 'agent',
        createdAt: nowMs(),
      })
      .run();
    s.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, created.taskId)).run();

    const schema = JSON.stringify({
      type: 'object',
      required: ['verdict', 'score'],
      properties: { verdict: { enum: ['pass', 'fail'] }, score: { type: 'number' } },
      additionalProperties: false,
    });

    const waitOk = await runCli(
      ['--host', host, 'wait', created.taskId, '--output-schema', schema, '--json'],
      { env },
    );
    expect(waitOk.code, waitOk.stderr).toBe(0);
    expect(JSON.parse(waitOk.stdout)).toMatchObject({
      ok: true,
      taskId: created.taskId,
      phase: 'done',
      structured: { verdict: 'pass', score: 98 },
    });

    const badSchema = JSON.stringify({
      type: 'object',
      required: ['missingField'],
      properties: { missingField: { type: 'string' } },
    });
    const waitBad = await runCli(
      ['--host', host, 'wait', created.taskId, '--output-schema', badSchema, '--json'],
      { env },
    );
    expect(waitBad.code).toBe(4);
    expect(JSON.parse(waitBad.stdout)).toMatchObject({
      ok: false,
      exitCode: 4,
      code: 'SCHEMA_VALIDATION_FAILED',
    });

    const workspaceDir = tempDir('task-cli-open-');
    const openRes = await runCli(['--host', host, 'open', workspaceDir, '--json'], { env });
    expect(openRes.code, openRes.stderr).toBe(0);
    expect(JSON.parse(openRes.stdout)).toMatchObject({ ok: true, created: true });
  });

  test('logs -f --json and attach --json stream live SSE events as strict NDJSON on stdout', async () => {
    const { s, host, authToken } = await startLiveServer();
    const env: NodeJS.ProcessEnv = { CAIRN_TOKEN: authToken };
    const projDir = tempDir('task-cli-stream-');
    const initOpen = await runCli(
      ['--host', host, 'open', projDir, '--name', 'cli-stream', '--json'],
      { env },
    );
    expect(initOpen.code, initOpen.stderr).toBe(0);
    const projectId = (JSON.parse(initOpen.stdout) as { project: { id: string } }).project.id;

    const runRes = await runCli(
      ['--host', host, 'run', '--workspace', projectId, '--no-wait', '--json', 'Stream test'],
      { env },
    );
    const created = JSON.parse(runRes.stdout) as {
      taskId: string;
      todo: { conversationId: string };
    };

    const convId = newRecordId();
    s.db
      .insert(build)
      .values({
        id: convId,
        todoId: created.taskId,
        withPlan: false,
        prevPhase: 'todo',
        triggerSource: 'user',
        createdAt: nowMs(),
      })
      .run();
    s.db
      .update(todo)
      .set({ phase: 'building', latestBuildId: convId })
      .where(eq(todo.id, created.taskId))
      .run();
    const logsPromise = runCli(['--host', host, 'logs', created.taskId, '-f', '--json'], { env });
    await vi.waitFor(() => {
      expect(s.convHub.subscriberCount(convId)).toBeGreaterThan(0);
    });
    s.convHub.publishMessage(convId, {
      id: newRecordId(),
      role: 'assistant',
      content: 'streaming chunk 1',
      createdAt: nowMs(),
    });
    s.convHub.publish(convId, { type: 'done' });

    const logsRes = await logsPromise;
    expect(logsRes.code, logsRes.stdout + logsRes.stderr).toBe(0);
    expect(logsRes.stderr).toContain('Following logs');
    const lines = logsRes.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.some((ev) => ev.type === 'done')).toBe(true);
    await vi.waitFor(() => {
      expect(s.convHub.subscriberCount(convId)).toBe(0);
    });

    const attachPromise = runCli(['--host', host, 'attach', created.taskId, '--json'], { env });
    await vi.waitFor(() => {
      expect(s.convHub.subscriberCount(convId)).toBeGreaterThan(0);
    });
    s.convHub.publish(convId, { type: 'done' });
    const attachRes = await attachPromise;
    expect(attachRes.code, attachRes.stderr).toBe(0);
    expect(attachRes.stderr).toContain('Attached to task');
    const attachLines = attachRes.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(attachLines.some((ev) => ev.type === 'done')).toBe(true);
  });

  test('structured run fields, lifecycle, questions/approvals, inspection, coordinator, and api work live', async () => {
    const { s, host, authToken } = await startLiveServer();
    const env: NodeJS.ProcessEnv = { CAIRN_TOKEN: authToken };
    const projDir = tempDir('task-cli-controls-');
    const openRes = await runCli(
      ['--host', host, 'open', projDir, '--name', 'cli-controls', '--json'],
      { env },
    );
    expect(openRes.code, openRes.stderr).toBe(0);
    const projectId = (JSON.parse(openRes.stdout) as { project: { id: string } }).project.id;

    // 1. Structured run flags persist cleanly on routeOverride without [harness:] spec hack
    const machineId = insertMachine(s, { name: 'pinned-box', kind: 'local' });
    const runRes = await runCli(
      [
        '--host',
        host,
        'run',
        '--workspace',
        projectId,
        '--title',
        'Structured run',
        '--model',
        'anthropic/claude-sonnet-4-6',
        '--effort',
        'high',
        '--harness',
        'claude-code',
        '--machine',
        machineId,
        '--helper-policy',
        'none',
        '--no-wait',
        '--json',
        'Verify structured fields',
      ],
      { env },
    );
    expect(runRes.code, runRes.stdout + runRes.stderr).toBe(0);
    const runPayload = JSON.parse(runRes.stdout) as {
      taskId: string;
      todo: { spec: string; routeOverride: Record<string, unknown> };
    };
    expect(runPayload.todo.spec).toBe('Verify structured fields');
    expect(runPayload.todo.routeOverride).toMatchObject({
      machineId,
      effort: 'high',
      harness: 'claude-code',
      helperPolicy: 'none',
      model: {
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-6',
        thinkingLevel: 'high',
      },
    });

    // 2. Seed worker + helper sessions for helpers, pr, and stop
    const parentSessId = newRecordId();
    const helperSessId = newRecordId();
    const now = nowMs();
    s.db
      .insert(session)
      .values([
        {
          id: parentSessId,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'claude',
          machineId,
          projectId,
          status: 'active',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 100,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: helperSessId,
          teamId: s.team.id,
          kind: 'helper',
          runtime: 'claude',
          machineId,
          projectId,
          parentSessionId: parentSessId,
          workspaceMode: 'shared',
          status: 'completed',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 100,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();
    s.db
      .insert(build)
      .values({
        id: parentSessId,
        todoId: runPayload.taskId,
        withPlan: false,
        prevPhase: 'todo',
        triggerSource: 'user',
        createdAt: now,
      })
      .run();
    s.db
      .update(todo)
      .set({ phase: 'building', latestBuildId: parentSessId })
      .where(eq(todo.id, runPayload.taskId))
      .run();

    const helpersRes = await runCli(['--host', host, 'helpers', runPayload.taskId, '--json'], {
      env,
    });
    expect(helpersRes.code, helpersRes.stdout + helpersRes.stderr).toBe(0);
    expect(
      (JSON.parse(helpersRes.stdout) as { helpers: Array<{ id: string }> }).helpers.map(
        (h) => h.id,
      ),
    ).toEqual([helperSessId]);

    const artRes = await runCli(['--host', host, 'artifacts', runPayload.taskId, '--json'], {
      env,
    });
    expect(artRes.code, artRes.stdout + artRes.stderr).toBe(0);
    expect(JSON.parse(artRes.stdout)).toMatchObject({ ok: true, taskId: runPayload.taskId });

    const prRes = await runCli(['--host', host, 'pr', runPayload.taskId, '--json'], { env });
    expect(prRes.code, prRes.stdout + prRes.stderr).toBe(0);
    expect(JSON.parse(prRes.stdout)).toMatchObject({ ok: true, taskId: runPayload.taskId });

    // 3. Coordinator chat + history + questions/approve
    const chatRes = await runCli(['--host', host, 'chat', 'Hello from live CLI test', '--json'], {
      env,
    });
    expect(chatRes.code, chatRes.stdout + chatRes.stderr).toBe(0);
    const threadId = (JSON.parse(chatRes.stdout) as { threadId: string }).threadId;
    expect(threadId).toBeTruthy();

    const histRes = await runCli(['--host', host, 'history', '--limit', '10', '--json'], { env });
    expect(histRes.code, histRes.stdout + histRes.stderr).toBe(0);
    expect(JSON.parse(histRes.stdout)).toMatchObject({ ok: true });

    const chiefRow = s.db.select().from(chief).where(eq(chief.teamId, s.team.id)).get();
    const mainThread = s.db
      .select()
      .from(chiefThread)
      .where(eq(chiefThread.teamId, s.team.id))
      .get();
    expect(chiefRow).toBeTruthy();
    expect(mainThread).toBeTruthy();

    const reqId = `ask-${newRecordId().slice(0, 12)}`;
    const approvalCard = {
      kind: ASK_USER_QUESTION_KIND,
      requestId: reqId,
      status: 'pending',
      questions: [
        {
          header: 'Deploy',
          question: 'Approve action?',
          options: [
            { label: 'Approve', decision: 'allow-once' },
            { label: 'Decline', decision: 'refuse' },
          ],
        },
      ],
      answers: null,
      askedFor: [`${OAR_SESSION_PREFIX}${parentSessId}`, 'oar-approval-request:ap_1'],
    };
    s.db
      .insert(chiefMessage)
      .values({
        id: reqId,
        threadId: mainThread!.id,
        role: 'assistant',
        content: JSON.stringify(approvalCard),
        createdAt: now + 1,
      })
      .run();

    const qRes = await runCli(['--host', host, 'questions', '--json'], { env });
    expect(qRes.code, qRes.stdout + qRes.stderr).toBe(0);
    expect(
      (JSON.parse(qRes.stdout) as { questions: Array<{ requestId: string }> }).questions.some(
        (q) => q.requestId === reqId,
      ),
    ).toBe(true);

    const approveRes = await runCli(['--host', host, 'approve', reqId, '--json'], { env });
    expect(approveRes.code, approveRes.stdout + approveRes.stderr).toBe(0);
    expect(JSON.parse(approveRes.stdout)).toMatchObject({ ok: true, requestId: reqId });

    // 4. stop, cancel, retry (on fresh todo), archive, and cairn api
    const stopRes = await runCli(['--host', host, 'stop', runPayload.taskId, '--json'], { env });
    expect(stopRes.code, stopRes.stdout + stopRes.stderr).toBe(0);
    expect(JSON.parse(stopRes.stdout)).toMatchObject({ ok: true, taskId: runPayload.taskId });

    const cancelRes = await runCli(['--host', host, 'cancel', runPayload.taskId, '--json'], {
      env,
    });
    expect(cancelRes.code, cancelRes.stdout + cancelRes.stderr).toBe(0);
    expect(JSON.parse(cancelRes.stdout)).toMatchObject({
      ok: true,
      taskId: runPayload.taskId,
      phase: 'closed',
    });

    const apiRes = await runCli(
      ['--host', host, 'api', 'GET', `/api/todos/${runPayload.taskId}`, '--json'],
      { env },
    );
    expect(apiRes.code, apiRes.stdout + apiRes.stderr).toBe(0);
    expect(JSON.parse(apiRes.stdout)).toMatchObject({ id: runPayload.taskId, phase: 'closed' });

    const archiveRes = await runCli(['--host', host, 'archive', runPayload.taskId, '--json'], {
      env,
    });
    expect(archiveRes.code, archiveRes.stdout + archiveRes.stderr).toBe(0);
    expect(JSON.parse(archiveRes.stdout)).toMatchObject({ ok: true, taskId: runPayload.taskId });
  });
});
