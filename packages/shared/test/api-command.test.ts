import { Readable } from 'node:stream';
import { describe, expect, test } from 'vitest';
import { executeApiSubcommand } from '../src/node/task-cli/api-command.js';
import { TASK_CLI_EXIT, TaskCliError } from '../src/node/task-cli/errors.js';
import type { TaskCliIo } from '../src/node/task-cli/shared-types.js';

function createTestIo(): { io: TaskCliIo; stdout: () => string } {
  let out = '';
  return {
    io: {
      command: 'cairn',
      cwd: process.cwd(),
      env: {},
      writeOut: (s) => {
        out += s;
      },
      writeErr: () => {},
    },
    stdout: () => out,
  };
}

describe('executeApiSubcommand validation', () => {
  test('rejects protocol-relative paths, relative paths, and GET with --data before network I/O', async () => {
    let calls = 0;
    const client = {
      target: {
        transport: 'http' as const,
        baseUrl: 'http://127.0.0.1:8787',
        display: 'http://127.0.0.1:8787',
        token: '',
        homeDir: '',
      },
      fetchImpl: (async () => {
        calls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    };

    const { io } = createTestIo();

    await expect(
      executeApiSubcommand(['GET', '//evil.example/steal'], new Map(), client, io),
    ).rejects.toMatchObject({ exitCode: TASK_CLI_EXIT.usage, code: 'INVALID_PATH' });

    await expect(
      executeApiSubcommand(['GET', 'api/todos'], new Map(), client, io),
    ).rejects.toMatchObject({ exitCode: TASK_CLI_EXIT.usage, code: 'INVALID_PATH' });

    await expect(
      executeApiSubcommand(
        ['GET', '/api/todos'],
        new Map<string, string | true>([['--data', '{"a":1}']]),
        client,
        io,
      ),
    ).rejects.toBeInstanceOf(TaskCliError);

    expect(calls).toBe(0);

    const postCode = await executeApiSubcommand(
      ['POST', '/api/echo'],
      new Map<string, string | true>([['--data', '{"a":1}']]),
      client,
      io,
    );
    expect(postCode).toBe(TASK_CLI_EXIT.done);
    expect(calls).toBe(1);
  });
  test('validates missing positional args, supports GET without --data, and parses --data from stdin or JSON', async () => {
    const receivedBodies: Array<string | undefined> = [];
    const client = {
      target: {
        transport: 'http' as const,
        baseUrl: 'http://127.0.0.1:8787',
        display: 'http://127.0.0.1:8787',
        token: '',
        homeDir: '',
      },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        receivedBodies.push(typeof init?.body === 'string' ? init.body : undefined);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    };

    const { io, stdout } = createTestIo();

    await expect(executeApiSubcommand(['GET'], new Map(), client, io)).rejects.toMatchObject({
      exitCode: TASK_CLI_EXIT.usage,
      code: 'MISSING_API_ARGS',
    });

    await expect(
      executeApiSubcommand(
        ['POST', '/api/stdin'],
        new Map<string, string | true>([['--data', '-']]),
        client,
        io,
      ),
    ).rejects.toMatchObject({
      exitCode: TASK_CLI_EXIT.usage,
      code: 'MISSING_STDIN',
    });

    expect(await executeApiSubcommand(['GET', '/api/todos'], new Map(), client, io)).toBe(
      TASK_CLI_EXIT.done,
    );
    expect(receivedBodies[0]).toBeUndefined();
    expect(stdout()).toContain('{"ok":true}');

    const stdinIo: TaskCliIo = {
      ...io,
      stdin: Readable.from(['{"from":"stdin"}']),
    };
    expect(
      await executeApiSubcommand(
        ['POST', '/api/stdin'],
        new Map<string, string | true>([['--data', '-']]),
        client,
        stdinIo,
      ),
    ).toBe(TASK_CLI_EXIT.done);
    expect(receivedBodies[1]).toBe('{"from":"stdin"}');
  });

  test('maps 401 to UNAUTHORIZED/unreachable and non-2xx errors to HTTP_<status>/failed', async () => {
    const makeClient = (status: number, body: string) => ({
      target: {
        transport: 'http' as const,
        baseUrl: 'http://127.0.0.1:8787',
        display: 'http://127.0.0.1:8787',
        token: '',
        homeDir: '',
      },
      fetchImpl: (async () => new Response(body, { status })) as typeof fetch,
    });

    const { io } = createTestIo();

    await expect(
      executeApiSubcommand(
        ['GET', '/api/secret'],
        new Map(),
        makeClient(401, '{"error":"nope"}'),
        io,
      ),
    ).rejects.toMatchObject({
      exitCode: TASK_CLI_EXIT.unreachable,
      code: 'UNAUTHORIZED',
    });

    await expect(
      executeApiSubcommand(
        ['GET', '/api/boom'],
        new Map(),
        makeClient(500, '{"error":"boom"}'),
        io,
      ),
    ).rejects.toMatchObject({
      exitCode: TASK_CLI_EXIT.failed,
      code: 'HTTP_500',
    });
  });
});
