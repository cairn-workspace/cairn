import { describe, expect, test } from 'vitest';
import { TASK_CLI_EXIT, TaskCliError } from '../src/node/task-cli/errors.js';
import { runTaskCliCommand } from '../src/node/task-cli/index.js';
import { resolveTaskTarget } from '../src/node/task-cli/target.js';
import { CAIRN_API_OPS } from '../src/protocol/client-api/index.js';

function captureIo(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      command: 'cairn',
      writeOut: (text: string) => {
        out.push(text);
      },
      writeErr: (text: string) => {
        err.push(text);
      },
      env,
      cwd: '/tmp',
    },
  };
}

describe('task-cli target and auto-ops --data validation', () => {
  test('rejects malformed percent-encoding in ssh:// username with INVALID_TARGET', () => {
    expect(() => resolveTaskTarget({ hostFlag: 'ssh://%ZZ@example.com', env: {} })).toThrowError(
      TaskCliError,
    );
    try {
      resolveTaskTarget({ hostFlag: 'ssh://%ZZ@example.com', env: {} });
    } catch (err) {
      expect(err).toBeInstanceOf(TaskCliError);
      expect((err as TaskCliError).exitCode).toBe(TASK_CLI_EXIT.usage);
      expect((err as TaskCliError).code).toBe('INVALID_TARGET');
    }
  });

  test('rejects empty npipe:// target with INVALID_TARGET', () => {
    expect(() => resolveTaskTarget({ hostFlag: 'npipe://', env: {} })).toThrowError(TaskCliError);
    try {
      resolveTaskTarget({ hostFlag: 'npipe://', env: {} });
    } catch (err) {
      expect(err).toBeInstanceOf(TaskCliError);
      expect((err as TaskCliError).exitCode).toBe(TASK_CLI_EXIT.usage);
      expect((err as TaskCliError).code).toBe('INVALID_TARGET');
    }
  });

  test('rejects pairing URL with non-URL server parameter', () => {
    expect(() =>
      resolveTaskTarget({ hostFlag: 'cairn://pair?server=not-a-url', env: {} }),
    ).toThrowError(TaskCliError);
    try {
      resolveTaskTarget({ hostFlag: 'cairn://pair?server=not-a-url', env: {} });
    } catch (err) {
      expect(err).toBeInstanceOf(TaskCliError);
      expect((err as TaskCliError).exitCode).toBe(TASK_CLI_EXIT.usage);
      expect((err as TaskCliError).code).toBe('INVALID_TARGET');
    }
  });

  test('rejects non-object JSON passed to --data in auto-ops commands', async () => {
    for (const payload of ['[]', '123', '"text"', 'null']) {
      const cap = captureIo({ CAIRN_HOME: '/tmp/cairn-fuzz-home' });
      const code = await runTaskCliCommand(['skills', 'ls', '--data', payload, '--json'], cap.io, {
        ops: CAIRN_API_OPS,
      });
      expect(code).toBe(TASK_CLI_EXIT.usage);
      expect(JSON.parse(cap.out.join(''))).toMatchObject({
        ok: false,
        exitCode: TASK_CLI_EXIT.usage,
        code: 'INVALID_JSON',
      });
    }
  });

  test('rejects pairing URL with non-http/https server protocol', () => {
    for (const hostFlag of [
      'cairn://pair?server=ftp://example.com',
      'cairn://pair?server=file:///etc/passwd',
    ]) {
      expect(() => resolveTaskTarget({ hostFlag, env: {} })).toThrowError(TaskCliError);
      try {
        resolveTaskTarget({ hostFlag, env: {} });
      } catch (err) {
        expect(err).toBeInstanceOf(TaskCliError);
        expect((err as TaskCliError).exitCode).toBe(TASK_CLI_EXIT.usage);
        expect((err as TaskCliError).code).toBe('INVALID_TARGET');
      }
    }
  });

  test('accepts valid http and https pairing URLs, non-empty npipe, and valid ssh usernames', () => {
    const httpTarget = resolveTaskTarget({
      hostFlag: 'cairn://pair?server=http://127.0.0.1:4100',
      env: {},
    });
    expect(httpTarget.transport).toBe('http');
    expect(httpTarget.baseUrl).toBe('http://127.0.0.1:4100');

    const httpsTarget = resolveTaskTarget({
      hostFlag: 'cairn://pair?server=https://cairn.example.com',
      env: {},
    });
    expect(httpsTarget.transport).toBe('http');
    expect(httpsTarget.baseUrl).toBe('https://cairn.example.com');

    const npipeTarget = resolveTaskTarget({
      hostFlag: 'npipe://./pipe/cairn-daemon',
      env: {},
    });
    expect(npipeTarget.transport).toBe('socket');
    expect(npipeTarget.socketPath).toBe('.\\pipe\\cairn-daemon');

    const sshWithUser = resolveTaskTarget({
      hostFlag: 'ssh://alice%20smith@example.com',
      env: {},
    });
    expect(sshWithUser.transport).toBe('ssh');
    expect(sshWithUser.ssh?.user).toBe('alice smith');

    const sshNoUser = resolveTaskTarget({
      hostFlag: 'ssh://example.com',
      env: {},
    });
    expect(sshNoUser.transport).toBe('ssh');
    expect(sshNoUser.ssh?.user).toBeNull();
  });

  test('rejects empty or whitespace-only --host and --home flags instead of silently falling back', async () => {
    for (const args of [
      ['ls', '--host', '', '--json'],
      ['ls', '--host', '   ', '--json'],
      ['ls', '--host=', '--json'],
      ['ls', '--home', '', '--json'],
      ['ls', '--home', '   ', '--json'],
      ['ls', '--home=', '--json'],
      ['skills', 'ls', '--host', '', '--json'],
    ]) {
      const cap = captureIo({ CAIRN_HOME: '/tmp/cairn-fuzz-home' });
      const code = await runTaskCliCommand(args, cap.io, { ops: CAIRN_API_OPS });
      expect(code).toBe(TASK_CLI_EXIT.usage);
      expect(JSON.parse(cap.out.join(''))).toMatchObject({
        ok: false,
        exitCode: TASK_CLI_EXIT.usage,
        code: 'INVALID_TARGET',
      });
    }
  });

  test('rejects bare host:port targets with invalid ports or malformed hostnames', () => {
    for (const hostFlag of ['foo:999999', 'a:b:80', 'bad host:8787', ':::80']) {
      expect(() => resolveTaskTarget({ hostFlag, env: {} })).toThrowError(TaskCliError);
      try {
        resolveTaskTarget({ hostFlag, env: {} });
      } catch (err) {
        expect(err).toBeInstanceOf(TaskCliError);
        expect((err as TaskCliError).exitCode).toBe(TASK_CLI_EXIT.usage);
        expect((err as TaskCliError).code).toBe('INVALID_TARGET');
      }
    }
  });
});
