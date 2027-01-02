import { spawn } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACCESS_TOKEN_FILE_NAME, formatAccessTokenFile } from '@cairn/shared';
import { afterEach, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { runServerCommand } from '../src/system/server-command.js';

vi.setConfig({ testTimeout: 40_000 });

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function runServerBin(args: string[], home: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, CAIRN_HOME: home, PORT: '0', HOST: '127.0.0.1' };
  delete env.CAIRN_TOKEN;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args], {
    cwd: join(import.meta.dirname, '..'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve(null);
    }, 20_000);
    child.once('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  return { code, stdout, stderr };
}

function homeWithToken(token: string): string {
  const home = makeTestTempDir('cairn-server-command-');
  homes.push(home);
  writeFileSync(join(home, ACCESS_TOKEN_FILE_NAME), formatAccessTokenFile(token), { mode: 0o600 });
  return home;
}

function captureCommand(args: string[]) {
  let out = '';
  let err = '';
  const code = runServerCommand(args, {
    env: {},
    writeOut: (text) => {
      out += text;
    },
    writeErr: (text) => {
      err += text;
    },
  });
  return { code, out, err };
}

test('`cairn token` on the server package prints the owner token and serves nothing', async () => {
  const home = homeWithToken('a'.repeat(64));
  const result = await runServerBin(['token'], home);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout.split('\n')[0]).toBe('a'.repeat(64));
  expect(result.stdout).not.toContain('cairn-server online');
  expect(existsSync(join(home, 'server', 'server.db'))).toBe(false);
});

test('a Runner command on the server package names the Runner install instead of starting a server', async () => {
  const home = homeWithToken('b'.repeat(64));
  const result = await runServerBin(['start', '--server', 'http://127.0.0.1:8787'], home);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('<server-url>/install-runner.sh');
  expect(result.stdout).not.toContain('cairn-server online');
  expect(existsSync(join(home, 'server', 'server.db'))).toBe(false);
});

test('runServerCommand handles --help, -h, unknown flags, and no-arg serve', () => {
  expect(captureCommand([]).code).toBeNull();

  for (const flag of ['--help', '-h']) {
    const res = captureCommand([flag]);
    expect(res.code).toBe(0);
    expect(res.out).toContain('Usage:');
    expect(res.err).toBe('');
  }

  for (const flag of ['--unknown-flag', '-x', '--port']) {
    const res = captureCommand([flag]);
    expect(res.code).toBe(1);
    expect(res.out).toBe('');
    expect(res.err).toContain('Unknown option');
    expect(res.err).toContain('Usage:');
  }
});

test('`--help` and unknown flags exit with usage without opening or creating server data', async () => {
  const helpHome = makeTestTempDir('cairn-server-help-');
  homes.push(helpHome);
  const helpResult = await runServerBin(['--help'], helpHome);
  expect(helpResult.code, helpResult.stderr).toBe(0);
  expect(helpResult.stdout).toContain('Usage:');
  expect(helpResult.stdout).not.toContain('cairn-server online');
  expect(existsSync(join(helpHome, 'server'))).toBe(false);

  const badHome = makeTestTempDir('cairn-server-bad-flag-');
  homes.push(badHome);
  const badResult = await runServerBin(['--bogus'], badHome);
  expect(badResult.code).toBe(1);
  expect(badResult.stderr).toContain('Unknown option: --bogus');
  expect(badResult.stderr).toContain('Usage:');
  expect(badResult.stdout).not.toContain('cairn-server online');
  expect(existsSync(join(badHome, 'server'))).toBe(false);
});

test('subcommands token, password, pair, and docs-search print usage to stdout and exit 0 on --help/-h without side effects', () => {
  const token = 'c'.repeat(64);
  const home = homeWithToken(token);
  const env: NodeJS.ProcessEnv = { CAIRN_HOME: home };

  for (const args of [
    ['token', '--help'],
    ['token', '-h'],
    ['token', '--rotate', '--help'],
    ['password', '--help'],
    ['password', '-h'],
    ['pair', '--help'],
    ['pair', '-h'],
    ['docs-search', '--help'],
    ['docs-search', '-h'],
  ]) {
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
    expect(code, `args=${args.join(' ')} stderr=${err}`).toBe(0);
    expect(out, `args=${args.join(' ')}`).toContain(`Usage: cairn ${args[0]}`);
    expect(out, `args=${args.join(' ')}`).not.toContain(token);
    expect(err, `args=${args.join(' ')}`).toBe('');
  }

  expect(existsSync(join(home, 'server', 'server.db'))).toBe(false);
});

test('cairn password and token reject unknown flags and extra arguments without side effects', () => {
  const token = 'd'.repeat(64);
  const home = homeWithToken(token);
  const env: NodeJS.ProcessEnv = { CAIRN_HOME: home };

  for (const args of [
    ['password', '--show'],
    ['password', '--bogus'],
    ['password', 'extra'],
  ]) {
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
    expect(code, `args=${args.join(' ')}`).toBe(1);
    expect(out, `args=${args.join(' ')}`).toBe('');
    expect(err, `args=${args.join(' ')}`).toContain('Unknown option');
    expect(err, `args=${args.join(' ')}`).toContain('Usage: cairn password');
  }
  expect(existsSync(join(home, 'owner-password.json'))).toBe(false);

  for (const args of [
    ['token', '--roate'],
    ['token', '--bogus'],
    ['token', 'extra'],
    ['token', '--rotate', '--bogus'],
  ]) {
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
    expect(code, `args=${args.join(' ')}`).toBe(1);
    expect(out, `args=${args.join(' ')}`).toBe('');
    expect(err, `args=${args.join(' ')}`).toContain('Unknown option');
    expect(err, `args=${args.join(' ')}`).toContain('Usage: cairn token');
  }
});

test('cairn docs-search rejects unknown options and invalid --lang or --limit values', () => {
  for (const args of [
    ['docs-search', '--bogus', 'cairn'],
    ['docs-search', 'cairn', '--bogus'],
    ['docs-search', 'cairn', '--lang'],
    ['docs-search', 'cairn', '--lang', 'fr'],
    ['docs-search', 'cairn', '--limit'],
    ['docs-search', 'cairn', '--limit', 'abc'],
    ['docs-search', 'cairn', '--limit', '0'],
    ['docs-search', 'cairn', '--limit', '-5'],
    ['docs-search', 'cairn', '--limit', '1.5'],
  ]) {
    const res = captureCommand(args);
    expect(res.code, `args=${args.join(' ')}`).toBe(1);
    expect(res.out, `args=${args.join(' ')}`).toBe('');
    expect(res.err, `args=${args.join(' ')}`).toContain('Usage: cairn docs-search');
  }

  const valid = captureCommand(['docs-search', '--lang', 'en', '--limit', '2', '--json', 'cairn']);
  expect(valid.code, valid.err).toBe(0);
  expect(valid.err).toBe('');
  const parsed = JSON.parse(valid.out) as unknown[];
  expect(Array.isArray(parsed)).toBe(true);
  expect(parsed.length).toBeLessThanOrEqual(2);

  const literalFlag = captureCommand(['docs-search', '--', '--rotate']);
  expect(literalFlag.code, literalFlag.err).toBe(0);
  expect(Array.isArray(JSON.parse(literalFlag.out))).toBe(true);

  const equalsValid = captureCommand(['docs-search', '--lang=en', '--limit=2', 'cairn']);
  expect(equalsValid.code, equalsValid.err).toBe(0);
  expect(equalsValid.err).toBe('');
  const equalsParsed = JSON.parse(equalsValid.out) as unknown[];
  expect(Array.isArray(equalsParsed)).toBe(true);
  expect(equalsParsed.length).toBeLessThanOrEqual(2);

  for (const args of [
    ['docs-search', '--lang=', 'cairn'],
    ['docs-search', '--lang=fr', 'cairn'],
    ['docs-search', '--limit=', 'cairn'],
    ['docs-search', '--limit=0', 'cairn'],
    ['docs-search', '--limit=abc', 'cairn'],
  ]) {
    const res = captureCommand(args);
    expect(res.code, `args=${args.join(' ')}`).toBe(1);
    expect(res.out, `args=${args.join(' ')}`).toBe('');
    expect(res.err, `args=${args.join(' ')}`).toContain('Usage: cairn docs-search');
  }
});

test('cairn password --show via server binary exits 1 without creating password state', async () => {
  const home = homeWithToken('e'.repeat(64));
  const result = await runServerBin(['password', '--show'], home);
  expect(result.code).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('Unknown option');
  expect(existsSync(join(home, 'owner-password.json'))).toBe(false);
});
