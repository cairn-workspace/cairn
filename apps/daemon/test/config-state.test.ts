import { chmodSync, lstatSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { BRAND, ENV_VARS, MACHINE_TOKEN_PATTERN, WORKSPACE_HOOK_TIMEOUT_MS } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { DEFAULT_SERVER_URL, loadDaemonConfig, WorkspacesDirError } from '../src/machine/config.js';
import {
  forgetMachine,
  loadDaemonJson,
  loadMachineJson,
  saveMachineJson,
  statePaths,
  writeDaemonJson,
} from '../src/machine/state.js';
import { testTempDir } from './test-temp-dir.js';

function tmp(): string {
  return testTempDir('cairn-cfg-');
}

function modeBits(path: string): number {
  return statSync(path).mode & 0o777;
}

const sampleMachine = {
  machineId: 'm1',
  token: 'a'.repeat(64),
  teamId: 'team-1',
  serverUrl: 'http://x',
};

function withUmask<T>(mask: number, fn: () => T): T {
  const previous = process.umask(mask);
  try {
    return fn();
  } finally {
    process.umask(previous);
  }
}

describe('loadDaemonConfig (Settings seam precedence)', () => {
  test('defaults: CAIRN_SERVER defaults to DEFAULT_SERVER_URL, hostname name, ~/.cairn home', () => {
    const cfg = loadDaemonConfig({}, {});
    expect(loadDaemonConfig({ home: tmp() }, {}).serverUrl).toBe(DEFAULT_SERVER_URL);
    expect(cfg.home.endsWith(BRAND.homeDirName)).toBe(true);
    expect(cfg.workspacesDir).toBe(join(cfg.home, 'workspaces'));
    expect(cfg.foreground).toBe(false);
  });

  test('an enrolled home keeps its server when neither the flag nor the env names one', () => {
    const home = tmp();
    saveMachineJson(statePaths(home), { ...sampleMachine, serverUrl: 'http://127.0.0.1:8797' });
    expect(loadDaemonConfig({ home }, {}).serverUrl).toBe('http://127.0.0.1:8797');
    expect(loadDaemonConfig({ home }, { [ENV_VARS.server]: 'http://env:2' }).serverUrl).toBe(
      'http://env:2',
    );
    expect(loadDaemonConfig({ home, serverUrl: 'http://explicit:1' }, {}).serverUrl).toBe(
      'http://explicit:1',
    );
  });

  test('env layer: server, apiKey, and CAIRN_HOME honor env while workspacesDir/skillsDir stay derived from home/defaults', () => {
    const envHome = resolve('/tmp/isolated-env-home');
    const cfg = loadDaemonConfig(
      {},
      {
        [ENV_VARS.server]: 'http://10.0.0.2:9999/',
        [ENV_VARS.apiKey]: 'cairn_key',
        [ENV_VARS.team]: 'team-1',
        [ENV_VARS.home]: envHome,
        [ENV_VARS.workspacesDir]: '/tmp/ignored-missing-parent/workspaces',
        [ENV_VARS.skillsDir]: '/tmp/ignored-skills',
      },
    );
    expect(cfg.serverUrl).toBe('http://10.0.0.2:9999');
    expect(cfg.apiKey).toBe('cairn_key');
    expect(cfg.teamId).toBeUndefined();
    expect(cfg.home).toBe(envHome);
    expect(cfg.workspacesDir).toBe(resolve(join(envHome, 'workspaces')));
    expect(cfg.skillsDir).toBe(resolve(join(homedir(), '.agents', 'skills')));
    expect(statePaths(cfg.home).daemonLog).toBe(resolve(join(envHome, 'daemon.log')));
  });

  test('explicit home overrides CAIRN_HOME and blank CAIRN_HOME falls back to ~/.cairn', () => {
    const defaultHome = resolve(join(homedir(), BRAND.homeDirName));
    const explicitHome = tmp();
    expect(
      loadDaemonConfig({ home: explicitHome }, { [ENV_VARS.home]: '/tmp/ignored-env-home' }).home,
    ).toBe(resolve(explicitHome));
    expect(loadDaemonConfig({}, { [ENV_VARS.home]: '   ' }).home).toBe(defaultHome);
  });

  test('explicit args > env', () => {
    const cfg = loadDaemonConfig(
      { serverUrl: 'http://explicit:1', name: 'explicit-name' },
      { [ENV_VARS.server]: 'http://env:2' },
    );
    expect(cfg.serverUrl).toBe('http://explicit:1');
    expect(cfg.name).toBe('explicit-name');
  });

  test('skillsDir: fixed default = ~/.agents/skills; CAIRN_SKILLS_DIR env is ignored; programmatic input works', () => {
    const cfg = loadDaemonConfig({}, {});
    expect(cfg.skillsDir).toBe(join(homedir(), '.agents', 'skills'));

    const envDir = tmp();
    const viaEnv = loadDaemonConfig({}, { [ENV_VARS.skillsDir]: envDir });
    expect(viaEnv.skillsDir).toBe(join(homedir(), '.agents', 'skills'));

    const explicitDir = tmp();
    const viaInput = loadDaemonConfig({ skillsDir: explicitDir }, { [ENV_VARS.skillsDir]: envDir });
    expect(viaInput.skillsDir).toBe(explicitDir);
  });

  test('skillsDir pointing at a missing directory = non-fatal (empty skills set degraded by the scan layer, config does not throw)', () => {
    const missing = join(tmp(), 'no-such-skills-dir');
    expect(() => loadDaemonConfig({ skillsDir: missing }, {})).not.toThrow();
    expect(loadDaemonConfig({ skillsDir: missing }, {}).skillsDir).toBe(missing);
  });

  test('workspaces-dir guardrail: the parent directory must already exist (r3 §1.1 canon)', () => {
    const home = tmp();
    expect(() => loadDaemonConfig({ workspacesDir: join(home, 'ws') }, {})).not.toThrow();
    expect(() => loadDaemonConfig({ workspacesDir: join(home, 'missing', 'ws') }, {})).toThrow(
      WorkspacesDirError,
    );
  });
});

describe('#1149 environment hook timeout (hookTimeoutMs, same Settings seam precedence)', () => {
  test('default = WORKSPACE_HOOK_TIMEOUT_MS (20min, pinned on the ticket)', () => {
    const cfg = loadDaemonConfig({}, {});
    expect(cfg.hookTimeoutMs).toBe(WORKSPACE_HOOK_TIMEOUT_MS);
  });
  test('env override (CAIRN_HOOK_TIMEOUT_MS)', () => {
    const cfg = loadDaemonConfig({}, { [ENV_VARS.hookTimeoutMs]: '45000' });
    expect(cfg.hookTimeoutMs).toBe(45_000);
  });
  test('explicit args > env', () => {
    const cfg = loadDaemonConfig({ hookTimeoutMs: 60_000 }, { [ENV_VARS.hookTimeoutMs]: '45000' });
    expect(cfg.hookTimeoutMs).toBe(60_000);
  });
  test('env non-positive-integer (0/negative/NaN/float) = ignored, default used (silent default fallback)', () => {
    for (const bad of ['0', '-5', 'abc', '1.5']) {
      const cfg = loadDaemonConfig({}, { [ENV_VARS.hookTimeoutMs]: bad });
      expect(cfg.hookTimeoutMs).toBe(WORKSPACE_HOOK_TIMEOUT_MS);
    }
  });
});

describe('local state layout (02 §5.3)', () => {
  test('machine.json shape validation: bad token refused (64hex, r3 §1.3)', () => {
    const paths = statePaths(tmp());
    writeFileSync(
      paths.machineJson,
      JSON.stringify({ machineId: 'm', token: 'short', teamId: 't', serverUrl: 'u' }),
    );
    expect(loadMachineJson(paths)).toBeNull();
    const good = {
      machineId: 'm1',
      token: 'a'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://x',
    };
    expect(MACHINE_TOKEN_PATTERN.test(good.token)).toBe(true);
    saveMachineJson(paths, good);
    expect(loadMachineJson(paths)).toEqual(good);
    expect(forgetMachine(paths)).toBe(true);
    expect(loadMachineJson(paths)).toBeNull();
    expect(forgetMachine(paths)).toBe(false);
  });

  test('daemon.json {pid,startedAt,runner:"cli"}（r3 §1.3）', () => {
    const paths = statePaths(tmp());
    writeDaemonJson(paths, { pid: 4242, startedAt: 1, runner: 'cli' });
    expect(loadDaemonJson(paths)).toEqual({ pid: 4242, startedAt: 1, runner: 'cli' });
  });

  test.each([0o022, 0o000])(
    'saveMachineJson yields 0o600 under umask %o (create + repair overwrite)',
    (mask) => {
      withUmask(mask, () => {
        const paths = statePaths(tmp());
        saveMachineJson(paths, sampleMachine);
        expect(modeBits(paths.machineJson)).toBe(0o600);

        chmodSync(paths.machineJson, 0o644);
        expect(modeBits(paths.machineJson)).toBe(0o644);
        saveMachineJson(paths, { ...sampleMachine, serverUrl: 'http://y' });
        expect(modeBits(paths.machineJson)).toBe(0o600);
        expect(loadMachineJson(paths)?.serverUrl).toBe('http://y');
      });
    },
  );

  test('daemon.json is 0o600 under umask 022', () => {
    withUmask(0o022, () => {
      const paths = statePaths(tmp());
      writeDaemonJson(paths, { pid: 1, startedAt: 1, runner: 'cli' });
      expect(modeBits(paths.daemonJson)).toBe(0o600);
    });
  });

  test('saveMachineJson refuses a symlinked machine.json (does not follow or chmod)', () => {
    const paths = statePaths(tmp());
    const target = join(paths.home, 'machine-target.json');
    writeFileSync(target, '{}\n', { mode: 0o644 });
    symlinkSync(target, paths.machineJson);
    expect(() => saveMachineJson(paths, sampleMachine)).toThrow(/symlink|ELOOP|symbolic link/i);
    expect(modeBits(target)).toBe(0o644);
    expect(lstatSync(paths.machineJson).isSymbolicLink()).toBe(true);
  });

  test('loadMachineJson still reads a legacy 0644 machine.json', () => {
    const paths = statePaths(tmp());
    writeFileSync(paths.machineJson, `${JSON.stringify(sampleMachine, null, 2)}\n`, {
      mode: 0o644,
    });
    chmodSync(paths.machineJson, 0o644);
    expect(loadMachineJson(paths)).toEqual(sampleMachine);
  });

  test('loadDaemonConfig applies repointOverride only when explicitServerUrl matches repointedFrom and filters fallbackServerUrls', () => {
    const home = tmp();
    const paths = statePaths(home);
    saveMachineJson(paths, {
      ...sampleMachine,
      serverUrl: 'https://new.tail.ts.net/',
      repointedFrom: 'http://old.local:8787/',
      fallbackServerUrls: [
        'https://new.tail.ts.net/',
        'http://100.64.0.10:8787/',
        'http://100.64.0.10:8787',
        'http://192.168.1.20:8787/',
      ],
    });

    const repointed = loadDaemonConfig({ home, serverUrl: 'http://old.local:8787/' }, {});
    expect(repointed.serverUrl).toBe('https://new.tail.ts.net');
    expect(repointed.fallbackServerUrls).toEqual([
      'http://100.64.0.10:8787',
      'http://192.168.1.20:8787',
    ]);

    const withBlank = loadDaemonConfig(
      {
        home,
        serverUrl: 'http://old.local:8787/',
        fallbackServerUrls: ['  ', 'https://new.tail.ts.net/', 'http://100.64.0.10:8787/'],
      },
      {},
    );
    expect(withBlank.fallbackServerUrls).toEqual(['http://100.64.0.10:8787']);

    const otherExplicit = loadDaemonConfig(
      {
        home,
        serverUrl: 'http://other.local:8787/',
      },
      {},
    );
    expect(otherExplicit.serverUrl).toBe('http://other.local:8787');

    const noExplicit = loadDaemonConfig({ home }, {});
    expect(noExplicit.serverUrl).toBe('https://new.tail.ts.net');
  });
});
