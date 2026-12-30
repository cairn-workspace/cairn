import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  applyServiceEnv,
  type CommandResult,
  installRunnerService,
  MANAGED_UNIT_MARKER,
  removeRunnerService,
  renderRunnerUnit,
  runnerUnitName,
  SERVICE_ENV_FILE,
  type ServiceHost,
} from '../src/machine/runner-service.js';
import { startRunner, stopRunner } from '../src/machine/supervisor.js';

interface FakeManager {
  up: boolean;
  linger: 'yes' | 'no';
  lingerAllowed: boolean;
  enableFailure: string | null;
  units: Map<string, { enabled: boolean; active: boolean; pid: number }>;
  calls: string[];
  envs: NodeJS.ProcessEnv[];
  timeouts: Map<string, number | undefined>;
}

const ok = (stdout = ''): CommandResult => ({ status: 0, stdout, stderr: '' });
const fail = (stderr: string): CommandResult => ({ status: 1, stdout: '', stderr });

function fakeHost(root: string, overrides: Partial<FakeManager> = {}) {
  const manager: FakeManager = {
    up: true,
    linger: 'yes',
    lingerAllowed: true,
    enableFailure: null,
    units: new Map(),
    calls: [],
    envs: [],
    timeouts: new Map(),
    ...overrides,
  };
  let nextPid = 5000;
  const configHome = join(root, 'config');
  const unitFile = (unit: string) => join(configHome, 'systemd', 'user', unit);
  const systemctl = (args: string[]): CommandResult => {
    if (!manager.up) return fail('Failed to connect to bus: No such file or directory');
    const [verb, ...rest] = args;
    const unit = rest.find((arg) => arg.endsWith('.service')) ?? '';
    const state = manager.units.get(unit) ?? { enabled: false, active: false, pid: 0 };
    manager.units.set(unit, state);
    switch (verb) {
      case 'show-environment':
        return ok(`HOME=/home/ada\nXDG_CONFIG_HOME=${configHome}\n`);
      case 'daemon-reload':
        return ok();
      case 'enable':
        if (!existsSync(unitFile(unit))) return fail(`Unit file ${unit} does not exist.`);
        if (manager.enableFailure !== null) return fail(manager.enableFailure);
        state.enabled = true;
        if (rest.includes('--now') && !state.active) {
          state.active = true;
          state.pid = nextPid++;
        }
        return ok();
      case 'restart':
        state.active = true;
        state.pid = nextPid++;
        return ok();
      case 'disable':
        state.enabled = false;
        if (rest.includes('--now')) state.active = false;
        return ok();
      case 'is-active':
        return state.active ? ok('active\n') : { status: 3, stdout: 'inactive\n', stderr: '' };
      case 'is-enabled':
        return state.enabled ? ok('enabled\n') : { status: 1, stdout: 'disabled\n', stderr: '' };
      case 'show':
        return ok(`${state.active ? state.pid : 0}\n`);
      default:
        return fail(`unexpected systemctl ${args.join(' ')}`);
    }
  };
  const host: ServiceHost = {
    run: (command, args, env, timeoutMs) => {
      manager.calls.push(`${command} ${args.join(' ')}`);
      manager.timeouts.set(`${command} ${args.join(' ')}`, timeoutMs);
      manager.envs.push(env);
      if (command === 'systemctl') return systemctl(args.slice(1));
      if (args[0] === 'show-user') return ok(`${manager.linger}\n`);
      if (args[0] === 'enable-linger') return manager.lingerAllowed ? ok() : fail('Access denied');
      return fail(`unexpected ${command}`);
    },
    env: { PATH: '/usr/bin:/bin' },
    userHome: join(root, 'user'),
    user: 'ada',
    uid: 501,
    platform: 'linux',
    runtimeDir: null,
  };
  return { host, manager, unitFile };
}

const command = ['/usr/bin/node', '/opt/cairn-runner/dist/cli.mjs', 'supervise', 'start'];

describe('runner service (systemd user unit)', () => {
  const dirs: string[] = [];
  const tempDir = (prefix: string) => {
    const dir = makeTestTempDir(prefix);
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
  });

  it('installs, enables and starts a unit that systemd restarts after a crash and starts at boot', () => {
    const root = tempDir('svc-first-');
    const home = join(root, 'cairn home');
    const { host, manager, unitFile } = fakeHost(root);

    const result = installRunnerService(host, {
      home,
      command: [...command, '--server', 'http://10.0.0.5:8787'],
      workingDir: '/opt/cairn-runner/dist',
      activation: 'now',
    });

    const unit = runnerUnitName(home, host.userHome);
    expect(result).toEqual({
      kind: 'installed',
      unit,
      own: true,
      pid: 5000,
      state: 'started',
      linger: 'on',
    });
    const text = readFileSync(unitFile(unit), 'utf8');
    expect(text.startsWith(MANAGED_UNIT_MARKER)).toBe(true);
    expect(text).toContain(
      'ExecStart=/usr/bin/node /opt/cairn-runner/dist/cli.mjs supervise start --server http://10.0.0.5:8787',
    );
    expect(text).toContain(`Environment="CAIRN_HOME=${home}"`);
    expect(text).toContain('Restart=on-failure');
    expect(text).toContain('KillMode=mixed');
    expect(text).toContain('TimeoutStopSec=600');
    expect(text).toContain('WantedBy=default.target');
    expect(manager.calls).toContain(`systemctl --user enable --now ${unit}`);
    expect(manager.units.get(unit)).toMatchObject({ enabled: true, active: true });
  });

  it('is idempotent: a second start leaves a running service alone', () => {
    const root = tempDir('svc-again-');
    const home = join(root, 'home');
    const { host, manager } = fakeHost(root);
    const opts = { home, command, workingDir: '/opt', activation: 'now' as const };
    installRunnerService(host, opts);
    manager.calls.length = 0;

    const again = installRunnerService(host, opts);

    expect(again).toMatchObject({ kind: 'installed', state: 'already-running', pid: 5000 });
    expect(manager.calls).not.toContain('systemctl --user daemon-reload');
    expect(manager.calls.some((call) => call.includes(' restart '))).toBe(false);
  });

  it('rewrites the unit and asks for a restart when start options change while running', () => {
    const root = tempDir('svc-options-');
    const home = join(root, 'home');
    const { host, manager, unitFile } = fakeHost(root);
    installRunnerService(host, { home, command, workingDir: '/opt', activation: 'now' });
    manager.calls.length = 0;

    const changed = installRunnerService(host, {
      home,
      command: [...command, '--server', 'https://cairn.example'],
      workingDir: '/opt',
      activation: 'now',
    });

    expect(changed).toMatchObject({ kind: 'installed', state: 'options-changed' });
    expect(manager.calls).toContain('systemctl --user daemon-reload');
    expect(readFileSync(unitFile(runnerUnitName(home, host.userHome)), 'utf8')).toContain(
      '--server https://cairn.example',
    );
  });

  it('stop disables, stops and deletes the managed unit so a reboot does not bring it back', () => {
    const root = tempDir('svc-stop-');
    const home = join(root, 'home');
    const { host, manager, unitFile } = fakeHost(root);
    installRunnerService(host, { home, command, workingDir: '/opt', activation: 'now' });
    const unit = runnerUnitName(home, host.userHome);

    expect(removeRunnerService(host, home)).toEqual({
      kind: 'removed',
      unit,
      own: true,
      wasActive: true,
    });
    expect(manager.calls).toContain(`systemctl --user disable --now ${unit}`);
    expect(existsSync(unitFile(unit))).toBe(false);
    expect(manager.units.get(unit)).toMatchObject({ enabled: false, active: false });
  });

  it('drives a hand-written unit without rewriting or deleting it', () => {
    const root = tempDir('svc-foreign-');
    const { host, manager, unitFile } = fakeHost(root);
    const home = join(host.userHome, '.cairn');
    const unit = runnerUnitName(home, host.userHome);
    expect(unit).toBe('cairn-daemon.service');
    const own =
      '[Service]\nExecStart=/usr/local/bin/node /home/ada/cairn-runner/dist/cli.mjs start --foreground\n';
    mkdirSync(join(root, 'config', 'systemd', 'user'), { recursive: true });
    writeFileSync(unitFile(unit), own);

    const started = installRunnerService(host, {
      home,
      command,
      workingDir: '/opt',
      activation: 'now',
    });
    expect(started).toMatchObject({ kind: 'installed', own: false, state: 'started' });
    expect(readFileSync(unitFile(unit), 'utf8')).toBe(own);

    expect(removeRunnerService(host, home)).toMatchObject({ kind: 'removed', own: false });
    expect(readFileSync(unitFile(unit), 'utf8')).toBe(own);
    expect(manager.units.get(unit)).toMatchObject({ enabled: false, active: false });
  });

  it('gives every CAIRN_HOME its own unit; stopping one leaves the other running', () => {
    const root = tempDir('svc-homes-');
    const { host, manager, unitFile } = fakeHost(root);
    const a = join(root, 'a');
    const b = join(root, 'b');
    installRunnerService(host, { home: a, command, workingDir: '/opt', activation: 'now' });
    installRunnerService(host, { home: b, command, workingDir: '/opt', activation: 'now' });
    const unitA = runnerUnitName(a, host.userHome);
    const unitB = runnerUnitName(b, host.userHome);
    expect(unitA).not.toBe(unitB);

    removeRunnerService(host, a);

    expect(existsSync(unitFile(unitB))).toBe(true);
    expect(manager.units.get(unitB)).toMatchObject({ active: true, enabled: true });
  });

  it('reaches the user manager from an SSH session without XDG_RUNTIME_DIR', () => {
    const root = tempDir('svc-runtime-');
    const { host, manager } = fakeHost(root);
    host.runtimeDir = '/run/user/4242';

    installRunnerService(host, {
      home: join(root, 'h'),
      command,
      workingDir: '/opt',
      activation: 'now',
    });

    expect(manager.envs[0]?.XDG_RUNTIME_DIR).toBe('/run/user/4242');
  });

  it('enables lingering, and reports when polkit refuses it', () => {
    const root = tempDir('svc-linger-');
    const enabled = fakeHost(root, { linger: 'no' });
    expect(
      installRunnerService(enabled.host, {
        home: join(root, 'a'),
        command,
        workingDir: '/opt',
        activation: 'now',
      }),
    ).toMatchObject({ linger: 'enabled' });
    expect(enabled.manager.calls).toContain('loginctl enable-linger ada');

    const refused = fakeHost(root, { linger: 'no', lingerAllowed: false });
    expect(
      installRunnerService(refused.host, {
        home: join(root, 'b'),
        command,
        workingDir: '/opt',
        activation: 'now',
      }),
    ).toMatchObject({ kind: 'installed', linger: 'refused' });
  });

  it('reports a failed start with the systemctl error', () => {
    const root = tempDir('svc-fail-');
    const { host } = fakeHost(root, { enableFailure: 'Job failed: node: not found' });
    const home = join(root, 'h');

    expect(
      installRunnerService(host, { home, command, workingDir: '/opt', activation: 'now' }),
    ).toEqual({
      kind: 'failed',
      unit: runnerUnitName(home, host.userHome),
      detail: 'Job failed: node: not found',
    });
  });

  it('falls back to a background process when there is no systemd user manager', async () => {
    const root = tempDir('svc-nobus-');
    const { host } = fakeHost(root, { up: false });
    const cliPath = join(root, 'cli.mjs');
    writeFileSync(cliPath, 'process.exit(0);\n');

    const started = await startRunner({
      home: join(root, 'h'),
      runnerArgv: ['start', '--foreground'],
      cliPath,
      restart: false,
      host,
    });

    expect(started).toMatchObject({
      kind: 'detached',
      serviceFailure: 'Failed to connect to bus: No such file or directory',
    });
  });

  it('does not interrupt a Runner started by an older cairn start; it is enabled for the next boot', async () => {
    const root = tempDir('svc-legacy-');
    const home = join(root, 'h');
    const { host, manager } = fakeHost(root);
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'daemon.json'),
      JSON.stringify({ pid: process.pid, startedAt: Date.now(), runner: 'cli' }),
    );

    const started = await startRunner({
      home,
      runnerArgv: ['start', '--foreground'],
      cliPath: '/opt/cli.mjs',
      restart: false,
      host,
    });

    const unit = runnerUnitName(home, host.userHome);
    expect(started).toMatchObject({
      kind: 'service',
      legacyPid: process.pid,
      service: { state: 'next-boot' },
    });
    expect(manager.calls).toContain(`systemctl --user enable ${unit}`);
    expect(manager.units.get(unit)).toMatchObject({ enabled: true, active: false });
  });

  it('keeps --api-key out of the unit and process arguments, in a private env file instead', async () => {
    const root = tempDir('svc-key-');
    const home = join(root, 'h');
    const { host, unitFile } = fakeHost(root);
    host.env = {
      ...host.env,
      CAIRN_PARENT_PID: '1',
      CAIRN_SHELL_ENV_RESOLVED: '1',
      CAIRN_TOKEN: 'server-owner-token',
      CAIRN_SERVER_URL: 'http://10.0.0.5:8787',
      HTTPS_PROXY: 'http://proxy:3128',
      SECRET_TOKEN: 'x',
    };

    await startRunner({
      home,
      runnerArgv: ['start', '--foreground', '--team', 'T1'],
      cliPath: '/opt/cli.mjs',
      restart: false,
      apiKey: 'cairn_sk_test',
      host,
    });

    const envPath = join(home, SERVICE_ENV_FILE);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(envPath, 'utf8'))).toEqual({
      PATH: '/usr/bin:/bin',
      CAIRN_SERVER_URL: 'http://10.0.0.5:8787',
      HTTPS_PROXY: 'http://proxy:3128',
      CAIRN_API_KEY: 'cairn_sk_test',
    });
    expect(readFileSync(unitFile(runnerUnitName(home, host.userHome)), 'utf8')).not.toContain(
      'cairn_sk_test',
    );

    const serviceEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    applyServiceEnv(home, serviceEnv);
    expect(serviceEnv).toEqual({
      PATH: '/usr/bin:/bin',
      CAIRN_SERVER_URL: 'http://10.0.0.5:8787',
      HTTPS_PROXY: 'http://proxy:3128',
      CAIRN_API_KEY: 'cairn_sk_test',
    });

    writeFileSync(join(home, 'machine.json'), '{}');
    applyServiceEnv(home, {});
    expect(JSON.parse(readFileSync(envPath, 'utf8'))).not.toHaveProperty('CAIRN_API_KEY');

    const stopped = await stopRunner(home, host);
    expect(stopped).toMatchObject({ stopped: true, service: { kind: 'removed', own: true } });
    expect(existsSync(envPath)).toBe(false);
  });

  it('asks for a restart when start --api-key arrives while the service runs', async () => {
    const root = tempDir('svc-key-running-');
    const home = join(root, 'h');
    const { host } = fakeHost(root);
    const base = { home, runnerArgv: ['start', '--foreground'], cliPath: '/opt/cli.mjs', host };
    await startRunner({ ...base, restart: false });

    const again = await startRunner({ ...base, restart: false, apiKey: 'cairn_sk_new' });

    expect(again).toMatchObject({ kind: 'service', service: { state: 'options-changed' } });
  });

  it('does not ask for a restart just because the shell PATH differs, and keeps an unused key', async () => {
    const root = tempDir('svc-path-');
    const home = join(root, 'h');
    const { host } = fakeHost(root);
    const base = { home, runnerArgv: ['start', '--foreground'], cliPath: '/opt/cli.mjs', host };
    host.env = { PATH: '/home/ada/.local/state/fnm_multishells/111_1/bin:/usr/bin' };
    await startRunner({ ...base, restart: false, apiKey: 'cairn_sk_first' });

    host.env = { PATH: '/home/ada/.local/state/fnm_multishells/222_2/bin:/usr/bin' };
    const again = await startRunner({ ...base, restart: false });

    expect(again).toMatchObject({ service: { state: 'already-running' } });
    expect(JSON.parse(readFileSync(join(home, SERVICE_ENV_FILE), 'utf8'))).toMatchObject({
      CAIRN_API_KEY: 'cairn_sk_first',
    });
  });

  it('keeps the options the service was started with when start or restart get none', () => {
    const root = tempDir('svc-keep-');
    const home = join(root, 'h');
    const { host, unitFile } = fakeHost(root);
    const withServer = [...command, '--server', 'https://cairn.example', '--workspaces-dir', '/w'];
    installRunnerService(host, {
      home,
      command: withServer,
      workingDir: '/opt',
      activation: 'now',
    });

    installRunnerService(host, {
      home,
      command,
      workingDir: '/opt',
      activation: 'restart',
      rewrite: false,
    });

    expect(readFileSync(unitFile(runnerUnitName(home, host.userHome)), 'utf8')).toContain(
      '--server https://cairn.example --workspaces-dir /w',
    );
  });

  it('starts even when the saved environment file is corrupt', async () => {
    const root = tempDir('svc-corrupt-');
    const home = join(root, 'h');
    const { host } = fakeHost(root);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, SERVICE_ENV_FILE), '{not json');

    const started = await startRunner({
      home,
      runnerArgv: ['start', '--foreground'],
      cliPath: '/opt/cli.mjs',
      restart: false,
      host,
    });

    expect(started).toMatchObject({ kind: 'service', service: { state: 'started' } });
    const env: NodeJS.ProcessEnv = {};
    writeFileSync(join(home, SERVICE_ENV_FILE), '{not json');
    applyServiceEnv(home, env);
    expect(env).toEqual({});
  });

  it('waits long enough for systemd to stop a busy Runner', () => {
    const root = tempDir('svc-timeout-');
    const { host, manager } = fakeHost(root);
    const home = join(root, 'h');
    installRunnerService(host, { home, command, workingDir: '/opt', activation: 'restart' });
    const unit = runnerUnitName(home, host.userHome);

    expect(manager.timeouts.get(`systemctl --user restart ${unit}`)).toBeGreaterThanOrEqual(90_000);
    removeRunnerService(host, home);
    expect(manager.timeouts.get(`systemctl --user disable --now ${unit}`)).toBeGreaterThanOrEqual(
      90_000,
    );
  });

  it('stop still removes its own unit when the user manager is unreachable', () => {
    const root = tempDir('svc-stop-nobus-');
    const home = join(root, 'h');
    const { host, manager, unitFile } = fakeHost(root);
    installRunnerService(host, { home, command, workingDir: '/opt', activation: 'now' });
    const unit = runnerUnitName(home, host.userHome);
    const wants = join(root, 'config', 'systemd', 'user', 'default.target.wants', unit);
    mkdirSync(join(wants, '..'), { recursive: true });
    symlinkSync(unitFile(unit), wants);
    manager.up = false;
    host.env = { ...host.env, XDG_CONFIG_HOME: join(root, 'config') };

    expect(removeRunnerService(host, home)).toEqual({
      kind: 'unavailable',
      unit,
      removedFile: true,
    });
    expect(existsSync(unitFile(unit))).toBe(false);
    expect(existsSync(wants)).toBe(false);
  });

  it('never writes through a symlinked unit file', () => {
    const root = tempDir('svc-symlink-');
    const home = join(root, 'h');
    const { host, unitFile } = fakeHost(root);
    const unit = runnerUnitName(home, host.userHome);
    const target = join(root, 'dotfiles.service');
    writeFileSync(target, `${MANAGED_UNIT_MARKER}\n[Service]\nExecStart=/bin/true\n`);
    mkdirSync(join(root, 'config', 'systemd', 'user'), { recursive: true });
    symlinkSync(target, unitFile(unit));

    expect(
      installRunnerService(host, { home, command, workingDir: '/opt', activation: 'now' }),
    ).toMatchObject({ own: false });
    expect(readFileSync(target, 'utf8')).toContain('ExecStart=/bin/true');
  });

  it('escapes hostile paths so systemd reads them back unchanged', () => {
    const root = tempDir('svc-escape-');
    const home = join(root, 'we$ird "home" 100%');
    const text = renderRunnerUnit({
      home,
      command: [
        '/usr/bin/node',
        join(root, 'a b', 'cli.mjs'),
        'supervise',
        '--name',
        "it's $HOME 50%",
      ],
      workingDir: join(root, 'a b'),
    });

    expect(text).toContain(
      `Environment="CAIRN_HOME=${home.replaceAll('%', '%%').replaceAll('"', '\\"')}"`,
    );
    expect(text).toContain(`"it's $$HOME 50%%"`);
    expect(() =>
      renderRunnerUnit({ home: 'a\nExecStartPre=/bin/evil', command, workingDir: '/' }),
    ).toThrow();

    const verify = spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' });
    if (verify.status !== 0) return;
    const unitDir = join(root, 'units');
    mkdirSync(join(root, 'a b'), { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(join(root, 'a b', 'cli.mjs'), '');
    const file = join(unitDir, 'cairn-escape-test.service');
    writeFileSync(file, text.replace('/usr/bin/node', process.execPath));
    const shown = spawnSync('systemd-analyze', ['--user', 'verify', '--man=no', file], {
      encoding: 'utf8',
    });
    expect(shown.stderr).not.toMatch(/Invalid|Failed to parse|Unknown/);
  });
});
