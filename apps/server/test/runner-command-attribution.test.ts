import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACCESS_TOKEN_FILE_NAME, ENV_VARS, formatAccessTokenFile } from '@cairn/shared';
import { TASK_CLI_COMMANDS } from '@cairn/shared/task-cli';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { runServerCommand } from '../src/system/server-command.js';
import { startupMessage } from '../src/system/startup-log.js';

function capture(args: string[], env: NodeJS.ProcessEnv = {}) {
  let out = '';
  let err = '';
  const code = runServerCommand(args, {
    env,
    writeOut: (text) => {
      out += text;
    },
    writeErr: (text) => {
      err += text;
    },
  });
  return { code, out, err };
}

describe('server vs Runner command attribution', () => {
  test('a Runner command typed into the server binary names cairn-runner and keeps cairn as the server', () => {
    const { code, err } = capture(['start']);
    expect(code).toBe(1);
    expect(err).toContain('`cairn-runner start` is a Runner command');
    expect(err).toContain('This `cairn` is the server');
    expect(err).not.toContain('`cairn start` is a Runner command');
    const listed = /task CLI commands \((.*?)\);/.exec(err)?.[1]?.match(/[a-z-]+/g);
    expect(listed).toEqual([...TASK_CLI_COMMANDS]);
  });

  test('the server startup line tells the user to run cairn-runner start', () => {
    const message = startupMessage({ host: '127.0.0.1', port: 8787 });
    expect(message).toContain('`cairn-runner` CLI');
    expect(message).toContain('cairn-runner start --server http://127.0.0.1:8787');
    expect(message).not.toContain('`cairn start --server');
  });

  test('server token and password messages keep the server command name cairn', () => {
    const home = makeTestTempDir('cairn-server-attribution-');
    writeFileSync(join(home, ACCESS_TOKEN_FILE_NAME), formatAccessTokenFile('a'.repeat(64)));
    const { code, out } = capture(['token'], { [ENV_VARS.home]: home });
    expect(code).toBe(0);
    expect(out).toContain('`cairn password`');
    expect(out).not.toContain('cairn-runner');

    const empty = makeTestTempDir('cairn-server-attribution-empty-');
    const missing = capture(['token'], { [ENV_VARS.home]: empty });
    expect(missing.code).toBe(0);
    expect(missing.out).toContain('cairn token --rotate');
    expect(missing.out).not.toContain('cairn-runner');
  });
});
