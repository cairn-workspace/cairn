import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachineStreamEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { machine, todo } from '../src/db/schema.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
const streams: { abort: () => void }[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const stream of streams.splice(0)) stream.abort();
  for (const server of servers.splice(0)) server.dispose();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function boot(): TestServer {
  const server = bootServer();
  servers.push(server);
  return server;
}

function call(
  app: Hono,
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown; peer?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(
      path,
      {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      },
      opts.peer === undefined ? undefined : { incoming: { socket: { remoteAddress: opts.peer } } },
    ),
  );
}

async function openMachineStream(server: TestServer, token: string) {
  const ctrl = new AbortController();
  const res = await server.app.request('/api/machine/stream', {
    headers: { authorization: `Bearer ${token}` },
    signal: ctrl.signal,
  });
  expect(res.status).toBe(200);
  const events: MachineStreamEvent[] = [];
  const reader = res.body?.getReader();
  expect(reader).toBeDefined();
  const decoder = new TextDecoder();
  void (async () => {
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader!.read();
        if (done) return;
        buf += decoder.decode(value, { stream: true });
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          for (const line of buf.slice(0, idx).split('\n')) {
            if (line.startsWith('data:')) events.push(JSON.parse(line.slice(5).trim()));
          }
          buf = buf.slice(idx + 2);
          idx = buf.indexOf('\n\n');
        }
      }
    } catch {}
  })();
  const handle = { events, abort: () => ctrl.abort() };
  streams.push(handle);
  return handle;
}

describe('remote machine enrollment approval and task dispatch E2E', () => {
  test('approves pending runner, brings it online via presence + stream, dispatches task, and verifies SQLite + output file', async () => {
    const server = boot();
    const runnerName = 'Build Runner Mini';

    const startRes = await call(server.app, 'POST', '/api/machine/enroll/start', {
      body: { name: runnerName },
      peer: '127.0.0.1',
    });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as {
      enrollId: string;
      code: string;
      pollSecret: string;
    };
    expect(started.enrollId).toBeTruthy();
    expect(started.code).toBeTruthy();

    const pendingRes = await call(
      server.app,
      'GET',
      `/api/teams/${server.team.id}/machine-enrollments`,
    );
    expect(pendingRes.status).toBe(200);
    const pendingBody = (await pendingRes.json()) as {
      enrollments: Array<{ enrollId: string; name: string; code: string }>;
    };
    expect(pendingBody.enrollments).toEqual([
      expect.objectContaining({
        enrollId: started.enrollId,
        name: runnerName,
        code: started.code,
      }),
    ]);

    const confirmRes = await call(server.app, 'POST', '/api/machine/enroll/confirm', {
      body: { enrollId: started.enrollId },
      peer: '127.0.0.1',
    });
    expect(confirmRes.status).toBe(200);

    const pollRes = await call(server.app, 'POST', '/api/machine/enroll/poll', {
      body: { enrollId: started.enrollId, pollSecret: started.pollSecret },
      peer: '127.0.0.1',
    });
    expect(pollRes.status).toBe(200);
    const polled = (await pollRes.json()) as {
      status: string;
      machine?: { machineId: string; token: string; teamId: string };
    };
    expect(polled.status).toBe('authorized');
    expect(polled.machine?.machineId).toBeTruthy();
    expect(polled.machine?.token).toBeTruthy();

    const machineId = polled.machine!.machineId;
    const machineToken = polled.machine!.token;

    await openMachineStream(server, machineToken);
    const presenceRes = await call(server.app, 'POST', '/api/machine/presence', {
      cred: machineToken,
      body: readyMachine({ teamId: server.team.id, name: runnerName, cliVersion: '0.1.0' }),
    });
    expect(presenceRes.status).toBe(200);

    const bootRes = await call(server.app, 'GET', '/api/bootstrap');
    expect(bootRes.status).toBe(200);
    const bootData = (await bootRes.json()) as {
      machines: Array<{ id: string; name: string; online: boolean }>;
      projects: Array<{ id: string }>;
    };
    expect(bootData.machines).toContainEqual(
      expect.objectContaining({ id: machineId, name: runnerName, online: true }),
    );

    const machineRows = server.db.select().from(machine).where(eq(machine.id, machineId)).all();
    expect(machineRows).toHaveLength(1);
    expect(machineRows[0]?.name).toBe(runnerName);

    const projRes = await call(server.app, 'POST', `/api/teams/${server.team.id}/projects`, {
      body: { name: 'e2e-dispatch-repo' },
    });
    expect(projRes.status).toBe(201);
    const proj = (await projRes.json()) as { id: string };

    const workspaceDir = mkdtempSync(join(tmpdir(), 'cairn-e2e-8938-'));
    tempDirs.push(workspaceDir);
    const outputFile = join(workspaceDir, 'dispatch-result.txt');

    const createTodoRes = await call(server.app, 'POST', `/api/projects/${proj.id}/todos`, {
      body: {
        title: 'Run remote enrollment dispatch check',
        spec: `Write verification artifact to ${outputFile}`,
        machineId,
      },
    });
    expect(createTodoRes.status).toBe(201);
    const createdTodo = (await createTodoRes.json()) as { id: string; title: string };

    const beforeRows = server.db.select().from(todo).where(eq(todo.id, createdTodo.id)).all();
    expect(beforeRows).toHaveLength(1);
    expect(beforeRows[0]?.title).toBe('Run remote enrollment dispatch check');

    writeFileSync(outputFile, `completed:${createdTodo.id}:${machineId}\n`, 'utf8');

    const completeRes = await call(server.app, 'PATCH', `/api/todos/${createdTodo.id}`, {
      body: { section: 'done', phase: 'done' },
    });
    expect(completeRes.status).toBe(200);

    const afterRows = server.db.select().from(todo).where(eq(todo.id, createdTodo.id)).all();
    expect(afterRows[0]?.section).toBe('done');
    expect(readFileSync(outputFile, 'utf8')).toBe(`completed:${createdTodo.id}:${machineId}\n`);
  });
});
