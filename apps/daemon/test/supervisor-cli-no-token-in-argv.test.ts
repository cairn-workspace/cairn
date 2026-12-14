import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENV_VARS } from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildProgram, main } from '../src/cli.js';
import { runnerUnitName, SERVICE_ENV_FILE, type ServiceHost } from '../src/runner-service.js';
import { assertNoTokenInArgv, startRunner } from '../src/supervisor.js';

const FAKE_TOKEN = `cairn_${'0'.repeat(48)}`;
const TEST_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  TEST_DIRS.push(dir);
  return dir;
}

function makeFakeLinuxHost(root: string): {
  host: ServiceHost;
  unitFile: (name: string) => string;
} {
  const userHome = join(root, 'home');
  mkdirSync(userHome, { recursive: true });
  const unitFile = (name: string) => join(userHome, '.config/systemd/user', name);
  const host: ServiceHost = {
    platform: 'linux',
    userHome,
    uid: 1000,
    user: 'tester',
    env: { PATH: '/usr/bin:/bin', HOME: userHome },
    runtimeDir: null,
    run: (cmd, args) => {
      if (cmd === 'systemctl' && args.includes('show')) {
        return { status: 0, stdout: '0\n', stderr: '' };
      }
      if (cmd === 'systemctl' && args.includes('is-active')) {
        return { status: 3, stdout: 'inactive\n', stderr: '' };
      }
      if (cmd === 'systemctl' && args.includes('is-enabled')) {
        return { status: 1, stdout: 'disabled\n', stderr: '' };
      }
      if (cmd === 'loginctl' && args[0] === 'show-user') {
        return { status: 0, stdout: 'yes\n', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  };
  return { host, unitFile };
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (TEST_DIRS.length > 0) {
    const dir = TEST_DIRS.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('s197 runner never accepts or spawns tokens in argv', () => {
  it('assertNoTokenInArgv rejects --api-key, --token, equals forms, and raw tokens while allowing clean args', () => {
    expect(() => assertNoTokenInArgv(['start', '--foreground', '--team', 'T1'])).not.toThrow();
    expect(() => assertNoTokenInArgv(['start', '--api-key', 'secret'])).toThrow(/CAIRN_API_KEY/i);
    expect(() => assertNoTokenInArgv(['start', '--api-key=secret'])).toThrow(/CAIRN_API_KEY/i);
    expect(() => assertNoTokenInArgv(['start', '--token', 'secret'])).toThrow(/CAIRN_API_KEY/i);
    expect(() => assertNoTokenInArgv(['start', '--token=secret'])).toThrow(/CAIRN_API_KEY/i);
    expect(() => assertNoTokenInArgv(['start', '--name', FAKE_TOKEN])).toThrow(/CAIRN_API_KEY/i);
  });

  it('rejects --api-key flag and --api-key=value in CLI argv', async () => {
    await expect(
      main(['node', 'cli.mjs', 'start', '--api-key', FAKE_TOKEN, '--team', 'T1']),
    ).rejects.toThrow(/CAIRN_API_KEY/i);
    await expect(
      main(['node', 'cli.mjs', 'start', `--api-key=${FAKE_TOKEN}`, '--team', 'T1']),
    ).rejects.toThrow(/CAIRN_API_KEY/i);
  });

  it('rejects raw cairn_ API key tokens anywhere in CLI argv', async () => {
    await expect(main(['node', 'cli.mjs', 'start', '--name', FAKE_TOKEN])).rejects.toThrow(
      /CAIRN_API_KEY/i,
    );
  });

  it('rejects --api-key or raw tokens in startRunner runnerArgv', async () => {
    const root = makeTempDir('s197-sup-');
    const home = join(root, 'cairn-home');
    const { host } = makeFakeLinuxHost(root);
    await expect(
      startRunner({
        home,
        runnerArgv: ['start', '--foreground', '--api-key', FAKE_TOKEN],
        cliPath: '/opt/cairn/cli.mjs',
        restart: false,
        host,
      }),
    ).rejects.toThrow(/CAIRN_API_KEY/i);
    await expect(
      startRunner({
        home,
        runnerArgv: ['start', '--foreground', '--name', FAKE_TOKEN],
        cliPath: '/opt/cairn/cli.mjs',
        restart: false,
        host,
      }),
    ).rejects.toThrow(/CAIRN_API_KEY/i);
  });

  it('does not expose --api-key on buildProgram start command', () => {
    const program = buildProgram();
    const startCmd = program.commands.find((cmd) => cmd.name() === 'start');
    expect(startCmd).toBeDefined();
    const longFlags = (startCmd?.options ?? []).map((opt) => opt.long);
    expect(longFlags).not.toContain('--api-key');
  });

  it('stores CAIRN_API_KEY in mode-0600 service-env.json and keeps spawned argv token-free', async () => {
    const root = makeTempDir('s197-env-');
    const home = join(root, 'cairn-home');
    const { host, unitFile } = makeFakeLinuxHost(root);
    vi.stubEnv(ENV_VARS.apiKey, FAKE_TOKEN);
    const result = await startRunner({
      home,
      runnerArgv: ['start', '--foreground', '--team', 'T1'],
      cliPath: '/opt/cairn/cli.mjs',
      restart: false,
      apiKey: FAKE_TOKEN,
      host,
    });
    expect(result.kind).toBe('service');
    const envPath = join(home, SERVICE_ENV_FILE);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(envPath, 'utf8'))).toMatchObject({
      CAIRN_API_KEY: FAKE_TOKEN,
    });
    const unitText = readFileSync(unitFile(runnerUnitName(home, host.userHome)), 'utf8');
    expect(unitText).not.toContain('--api-key');
    expect(unitText).not.toContain(FAKE_TOKEN);
  });

  it('eval/self-use/computer.ts passes CAIRN_API_KEY via env rather than --api-key in argv', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const evalFile = resolve(here, '../../../eval/self-use/computer.ts');
    const source = readFileSync(evalFile, 'utf8');
    expect(source).not.toContain('--api-key');
    expect(source).toContain('CAIRN_API_KEY');
  });
});
