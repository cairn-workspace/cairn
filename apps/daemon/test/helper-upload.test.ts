import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Runtime } from '@botiverse/oar';
import { type ScriptedTurn, scriptedRuntime } from '@botiverse/oar/testing';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { HelperCrewManager } from '../src/runtime/oar/helper-crew.js';
import { type HelperUpload, uploadHelperSession } from '../src/runtime/oar/helper-upload.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class Rejected extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(`${status} ${code ?? ''}`);
  }
}

interface Post {
  path: string;
  body: Record<string, unknown>;
}

function createServer() {
  const posts: Post[] = [];
  const server = {
    posts,
    refuse: undefined as ((post: Post) => Error | undefined) | undefined,
    async post<T>(route: string, body: unknown): Promise<T> {
      const post = { path: route, body: body as Record<string, unknown> };
      const error = server.refuse?.(post);
      if (error) throw error;
      posts.push(post);
      return { session: { id: 'hs_1' } } as T;
    },
    registrations: () => posts.filter((post) => post.path.endsWith('/helpers')),
    statuses: () =>
      posts.filter((post) => post.path.endsWith('/status')).map((post) => post.body.status),
    records: () =>
      posts
        .filter((post) => post.path.endsWith('/append'))
        .flatMap(
          (post) => post.body.records as Array<{ oarSeq: number; kind: string; payload: object }>,
        ),
  };
  return server;
}

function startCrew(server: ReturnType<typeof createServer>, turn: (turn: ScriptedTurn) => unknown) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'cairn-helper-upload-'));
  dirs.push(cwd);
  const runtime: Runtime = scriptedRuntime({
    id: 'codex',
    turn: async (scripted) => {
      await turn(scripted);
    },
  });
  const uploads: HelperUpload[] = [];
  const crew = new HelperCrewManager({
    parentSessionId: 'worker-1',
    parentCwd: cwd,
    subagentsOptions: { cwd, runtimes: { get: () => runtime } },
    uploadHelper: (helper) => {
      const upload = uploadHelperSession({
        transport: server,
        parentSessionId: 'worker-1',
        parentRunEpoch: 3,
        helperKey: 'key-1',
        runtime: helper.runtime,
        workspaceMode: 'shared',
        session: helper.session,
        onClosedByServer: helper.stop,
        sleep: () => new Promise((resolve) => setImmediate(resolve)),
      });
      uploads.push(upload);
      return upload;
    },
  });
  const call = () => crew.callHelper({ runtime: 'codex', task: 'look around', name: 'scout' });
  return { crew, call, settled: () => Promise.all(uploads.map((upload) => upload.settled())) };
}

const untilAborted = (turn: ScriptedTurn) =>
  new Promise<void>((resolve) => turn.signal.addEventListener('abort', () => resolve()));

describe('a helper is uploaded as a session of its own', () => {
  test('its task, steps and reply reach the server in order, once, with each state', async () => {
    const server = createServer();
    const { crew, call, settled } = startCrew(server, async (turn) => {
      await turn.tool('Read', 'README.md', () => 'hello');
      turn.say(`answer to ${turn.input.slice(-5)}`);
    });
    expect((await call()).ok).toBe(true);
    await crew.waitHelpers(['scout'], 5_000);
    await vi.waitFor(() => expect(server.statuses()).toEqual(['warm_idle']));
    await crew.sendHelper('scout', 'again');
    await vi.waitFor(() => expect(server.statuses()).toEqual(['warm_idle', 'active', 'warm_idle']));
    await crew.closeAll();
    await settled();

    expect(server.registrations()).toEqual([
      {
        path: '/api/machine/oar/sessions/worker-1/helpers',
        body: {
          parentRunEpoch: 3,
          helperKey: 'key-1',
          runtime: 'codex',
          runtimeSessionId: expect.any(String),
          workspaceMode: 'shared',
        },
      },
    ]);
    const records = server.records();
    expect(records.map((record) => record.oarSeq)).toEqual(records.map((_, index) => index));
    expect(records.filter((record) => record.kind === 'user')).toHaveLength(2);
    expect(JSON.stringify(records)).toContain('look around');
    expect(JSON.stringify(records)).toContain('README.md');
    expect(server.statuses().at(-1)).toBe('completed');
  });

  test('a server that is away gets everything once it is back', async () => {
    const server = createServer();
    let failures = 4;
    server.refuse = () => (failures-- > 0 ? new Rejected(503) : undefined);
    const { crew, call, settled } = startCrew(server, (turn) => turn.say('done'));
    await call();
    await crew.waitHelpers(['scout'], 5_000);
    await crew.closeAll();
    await settled();
    expect(server.registrations()).toHaveLength(1);
    const records = server.records();
    expect(records.map((record) => record.oarSeq)).toEqual(records.map((_, index) => index));
    expect(server.statuses()).toEqual(['warm_idle', 'completed']);
  });

  test('a failed turn, a dead runtime and a stop each end as what they were', async () => {
    for (const [turn, end] of [
      [
        () => {
          throw new Error('no luck');
        },
        'failed',
      ],
      [(scripted: ScriptedTurn) => scripted.exit(1), 'failed'],
      [untilAborted, 'interrupted'],
    ] as const) {
      const server = createServer();
      const { crew, call, settled } = startCrew(server, turn);
      await call();
      if (end === 'failed') await crew.waitHelpers(['scout'], 5_000);
      await crew.stopHelper('scout');
      await settled();
      expect(server.statuses().at(-1)).toBe(end);
    }
  });

  test('a helper the server closed is stopped here too', async () => {
    const server = createServer();
    server.refuse = ({ path: route }) =>
      route.endsWith('/append') ? new Rejected(409, 'session_closed') : undefined;
    const { crew, call } = startCrew(server, untilAborted);
    await call();
    await vi.waitFor(() => expect(crew.listHelpers()[0]?.state).toBe('stopped'));
  });

  test('a server without helper sessions leaves the helper working', async () => {
    const server = createServer();
    server.refuse = () => new Rejected(404);
    const { crew, call } = startCrew(server, (turn) => turn.say('still here'));
    await call();
    const result = await crew.waitHelpers(['scout'], 5_000);
    expect(result.reports[0]?.text).toBe('still here');
    expect(crew.listHelpers()[0]?.state).toBe('idle');
    await crew.closeAll();
  });
});
