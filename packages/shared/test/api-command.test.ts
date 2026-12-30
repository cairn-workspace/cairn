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
});
