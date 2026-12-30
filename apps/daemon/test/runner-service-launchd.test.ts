import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  launchdManager,
  renderRunnerPlist,
  runnerAgentLabel,
} from '../src/machine/runner-launch-agent.js';
import type { CommandResult, ServiceHost } from '../src/machine/runner-service.js';
import { startRunner, stopRunner } from '../src/machine/supervisor.js';

const ok = (stdout = ''): CommandResult => ({ status: 0, stdout, stderr: '' });
const fail = (stderr: string): CommandResult => ({ status: 113, stdout: '', stderr });

function fakeMac(root: string, opts: { gui?: boolean; bootstrapFailure?: string } = {}) {
  const agents = new Map<string, number>();
  const lastExit = new Map<string, number>();
  const unloading = new Map<string, number>();
  const calls: string[] = [];
  let nextPid = 7000;
  const host: ServiceHost = {
    run: (command, args) => {
      calls.push(`${command} ${args.join(' ')}`);
      if (command !== '/bin/launchctl') return fail(`unexpected ${command}`);
      const [verb, first, second] = args;
      if (verb === 'print' && first === 'gui/501') {
        return opts.gui === false ? fail('Could not find domain for port identifier') : ok();
      }
      const label = (verb === 'bootstrap' ? second : first)
        ?.split('/')
        .pop()
        ?.replace(/\.plist$/, '');
      if (label === undefined) return fail('usage');
      switch (verb) {
        case 'print': {
          const left = unloading.get(label) ?? 0;
          if (left > 0) {
            unloading.set(label, left - 1);
            if (left === 1) agents.delete(label);
          }
          return agents.has(label)
            ? ok(
                agents.get(label) === 0
                  ? `gui/501/${label} = {\n\tstate = not running\n\tlast exit code = ${lastExit.get(label) ?? 0}\n}\n`
                  : `gui/501/${label} = {\n\tstate = running\n\tpid = ${agents.get(label)}\n}\n`,
              )
            : fail(`Could not find service "${label}" in domain for port`);
        }
        case 'enable':
        case 'disable':
          return ok();
        case 'bootstrap':
          if (opts.bootstrapFailure) return fail(opts.bootstrapFailure);
          if (!second || !existsSync(second)) return fail('Bootstrap failed: 2: No such file');
          if (agents.has(label)) return fail('Bootstrap failed: 5: Input/output error');
          agents.set(label, nextPid++);
          return ok();
        case 'bootout':
          unloading.set(label, 2);
          return ok();
        case 'kickstart':
          agents.set(label, nextPid++);
          return ok();
        default:
          return fail(`unexpected launchctl ${args.join(' ')}`);
      }
    },
    env: { PATH: '/usr/bin:/bin' },
    userHome: join(root, 'Users', 'ada'),
    user: 'ada',
    uid: 501,
    platform: 'darwin',
    runtimeDir: null,
  };
  const plist = (label: string) => join(host.userHome, 'Library', 'LaunchAgents', `${label}.plist`);
  return { host, agents, lastExit, calls, plist };
}

describe('runner service (macOS LaunchAgent)', () => {
  const dirs: string[] = [];
  const tempDir = (prefix: string) => {
    const dir = makeTestTempDir(prefix);
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
  });

  it('installs a KeepAlive LaunchAgent on first start, then leaves a running agent alone', async () => {
    const root = tempDir('agent-first-');
    const home = join(root, 'h');
    const { host, agents, calls, plist } = fakeMac(root);
    const base = { home, runnerArgv: ['start', '--foreground'], cliPath: '/opt/cli.mjs', host };

    const first = await startRunner({ ...base, restart: false });

    const label = runnerAgentLabel(home, host.userHome);
    expect(first).toMatchObject({
      kind: 'service',
      noun: 'launchd agent',
      service: { unit: label, own: true, state: 'started', pid: 7000, linger: 'login' },
    });
    const text = readFileSync(plist(label), 'utf8');
    expect(text).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(text).toContain('<key>SuccessfulExit</key>\n    <false/>');
    expect(text).toContain(`<string>${home}</string>`);
    expect(calls).toContain(`/bin/launchctl bootstrap gui/501 ${plist(label)}`);

    calls.length = 0;
    const again = await startRunner({ ...base, restart: false });
    expect(again).toMatchObject({ service: { state: 'already-running', pid: 7000 } });
    expect(calls.some((call) => call.includes('bootstrap') || call.includes('kickstart'))).toBe(
      false,
    );
    expect(agents.get(label)).toBe(7000);
  });

  it('restart reloads the agent so options written by an earlier start take effect', async () => {
    const root = tempDir('agent-restart-');
    const home = join(root, 'h');
    const { host, calls, plist } = fakeMac(root);
    const base = { home, cliPath: '/opt/cli.mjs', host };
    await startRunner({ ...base, runnerArgv: ['start', '--foreground'], restart: false });
    const label = runnerAgentLabel(home, host.userHome);
    const target = `gui/501/${label}`;
    const moved = ['start', '--foreground', '--server', 'https://cairn.example'];

    const noted = await startRunner({ ...base, runnerArgv: moved, restart: false });
    expect(noted).toMatchObject({ service: { state: 'options-changed', pid: 7000 } });
    expect(readFileSync(plist(label), 'utf8')).toContain('https://cairn.example');

    calls.length = 0;
    const restarted = await startRunner({
      ...base,
      runnerArgv: ['start', '--foreground'],
      restart: true,
      rewrite: false,
    });
    expect(calls).toContain(`/bin/launchctl bootout ${target}`);
    expect(calls).toContain(`/bin/launchctl bootstrap gui/501 ${plist(label)}`);
    expect(restarted).toMatchObject({ service: { state: 'started', pid: 7001 } });
    expect(readFileSync(plist(label), 'utf8')).toContain('https://cairn.example');
    expect(readFileSync(plist(label), 'utf8')).toContain('<key>ExitTimeOut</key>');
  });

  it('stop boots the agent out and deletes it, so the next login does not start it', async () => {
    const root = tempDir('agent-stop-');
    const home = join(root, 'h');
    const { host, agents, plist } = fakeMac(root);
    await startRunner({
      home,
      runnerArgv: ['start', '--foreground'],
      cliPath: '/opt/cli.mjs',
      restart: false,
      host,
    });
    const label = runnerAgentLabel(home, host.userHome);

    const stopped = await stopRunner(home, host);

    expect(stopped).toMatchObject({
      stopped: true,
      noun: 'launchd agent',
      service: { kind: 'removed', own: true },
    });
    expect(existsSync(plist(label))).toBe(false);
    expect(agents.has(label)).toBe(false);
  });

  it('uses the default label for ~/.cairn and never rewrites an agent the user linked in', () => {
    const root = tempDir('agent-foreign-');
    const { host, calls, plist } = fakeMac(root);
    const home = join(host.userHome, '.cairn');
    const label = runnerAgentLabel(home, host.userHome);
    expect(label).toBe('app.cairn.runner');
    const mine = join(root, 'dotfiles.plist');
    writeFileSync(mine, '<plist><!-- Managed by cairn start; cairn stop removes it. --></plist>');
    mkdirSync(join(host.userHome, 'Library', 'LaunchAgents'), { recursive: true });
    symlinkSync(mine, plist(label));

    const result = launchdManager.install(host, {
      home,
      command: ['/usr/bin/node', '/opt/cli.mjs'],
      workingDir: '/opt',
      activation: 'now',
    });

    expect(result).toMatchObject({ kind: 'installed', own: false });
    expect(readFileSync(mine, 'utf8')).toContain('<plist><!--');
    expect(launchdManager.remove(host, home)).toMatchObject({ kind: 'removed', own: false });
    expect(existsSync(mine)).toBe(true);
    expect(calls).toContain('/bin/launchctl disable gui/501/app.cairn.runner');
  });

  it('falls back to a background process without a GUI login session', async () => {
    const root = tempDir('agent-nogui-');
    const { host } = fakeMac(root, { gui: false });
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
      serviceFailure: 'Could not find domain for port identifier',
    });
  });

  it('reports a failed bootstrap with the launchctl error', async () => {
    const root = tempDir('agent-fail-');
    const home = join(root, 'h');
    const { host } = fakeMac(root, { bootstrapFailure: 'Bootstrap failed: 5: Input/output error' });

    const started = await startRunner({
      home,
      runnerArgv: ['start', '--foreground'],
      cliPath: '/opt/cli.mjs',
      restart: false,
      host,
    });

    expect(started).toMatchObject({
      kind: 'failed',
      noun: 'launchd agent',
      unit: runnerAgentLabel(home, host.userHome),
      detail: 'Bootstrap failed: 5: Input/output error',
    });
  });

  it('escapes paths so the plist stays valid XML', () => {
    const root = tempDir('agent-escape-');
    const home = join(root, 'a & <b> "c"');
    const text = renderRunnerPlist({
      label: 'app.cairn.runner.test',
      home,
      command: ['/usr/bin/node', '/opt/cli.mjs', '--name', "it's <mine>"],
      workingDir: '/opt',
    });

    expect(text).toContain('<string>it&apos;s &lt;mine&gt;</string>');
    expect(text).not.toContain('<b>');
    const file = join(root, 'agent.plist');
    writeFileSync(file, text);
    const lint = spawnSync('plutil', ['-lint', file], { encoding: 'utf8' });
    if (lint.error === undefined) expect(lint.status).toBe(0);
  });

  it('status reports a crash-looping agent as failed with where to look', async () => {
    const root = tempDir('agent-status-');
    const home = join(root, 'h');
    const { host, agents, lastExit } = fakeMac(root);
    await startRunner({
      home,
      runnerArgv: ['start', '--foreground'],
      cliPath: '/opt/cli.mjs',
      restart: false,
      host,
    });
    const label = runnerAgentLabel(home, host.userHome);
    expect(launchdManager.status(host, home)).toMatchObject({ active: 'active' });

    agents.set(label, 0);
    lastExit.set(label, 1);
    expect(launchdManager.status(host, home)).toMatchObject({ active: 'failed' });
  });

  it('refuses control characters that would make the plist invalid', () => {
    expect(() =>
      renderRunnerPlist({
        label: 'app.cairn.runner.x',
        home: '/Users/ada/\u0007cairn',
        command: ['/usr/bin/node'],
        workingDir: '/opt',
      }),
    ).toThrow(/control character/);
  });

  it('associates the rendered LaunchAgent plist with the native app bundle ID', () => {
    const nsh = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '../../nsh/nsh.json'), 'utf8'),
    ) as { id: string };
    const text = renderRunnerPlist({
      label: 'app.cairn.runner',
      home: '/Users/ada/.cairn',
      command: ['/usr/bin/node', '/opt/cli.mjs'],
      workingDir: '/opt',
    });
    expect(text).toContain(
      `<key>AssociatedBundleIdentifiers</key>\n  <array>\n    <string>${nsh.id}</string>\n  </array>`,
    );
    const root = tempDir('agent-assoc-');
    const file = join(root, 'agent.plist');
    writeFileSync(file, text);
    const lint = spawnSync('plutil', ['-lint', file], { encoding: 'utf8' });
    if (lint.error === undefined) expect(lint.status).toBe(0);
  });
});
