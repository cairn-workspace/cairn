import { mkdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { runTaskCliCommand } from '@cairn/shared/task-cli';
import { serve } from '@hono/node-server';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { build, message, todo } from '../src/db/schema.js';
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
});
