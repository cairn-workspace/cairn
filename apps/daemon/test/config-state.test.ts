import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  BRAND,
  DEVICE_ID_PATTERN,
  ENV_VARS,
  MACHINE_TOKEN_PATTERN,
  WORKSPACE_HOOK_TIMEOUT_MS,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { DEFAULT_SERVER_URL, loadDaemonConfig, WorkspacesDirError } from '../src/config.js';
import {
  ensureStateDirs,
  forgetMachine,
  loadDaemonJson,
  loadMachineJson,
  loadOrCreateDeviceJson,
  recordSession,
  resolveSessionFile,
  saveMachineJson,
  statePaths,
  writeDaemonJson,
} from '../src/state.js';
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

  test('env layer: server, apiKey, and CAIRN_HOME honor env while workspacesDir/skillsDir/mcpConfig stay derived from home/defaults', () => {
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
        [ENV_VARS.mcpConfig]: '/tmp/ignored-mcp.json',
      },
    );
    expect(cfg.serverUrl).toBe('http://10.0.0.2:9999');
    expect(cfg.apiKey).toBe('cairn_key');
    expect(cfg.teamId).toBeUndefined();
    expect(cfg.home).toBe(envHome);
    expect(cfg.workspacesDir).toBe(resolve(join(envHome, 'workspaces')));
    expect(cfg.skillsDir).toBe(resolve(join(homedir(), '.agents', 'skills')));
    expect(cfg.mcpConfigPath).toBe(resolve(join(envHome, 'mcp.json')));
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

  test('mcpConfigPath default = cairn home mcp.json', () => {
    const cfg = loadDaemonConfig({}, {});
    expect(cfg.mcpConfigPath).toBe(join(homedir(), '.cairn', 'mcp.json'));
  });

  test('mcpConfigPath ignores CAIRN_MCP_CONFIG env override and stays fixed to <home>/mcp.json', () => {
    const cfg = loadDaemonConfig({}, { [ENV_VARS.mcpConfig]: '/tmp/custom-claude.json' });
    expect(cfg.mcpConfigPath).toBe(join(homedir(), '.cairn', 'mcp.json'));
  });

  test('mcpConfigPath explicit args > env', () => {
    const cfg = loadDaemonConfig(
      { mcpConfigPath: '/explicit-claude.json' },
      { [ENV_VARS.mcpConfig]: '/env-claude.json' },
    );
    expect(cfg.mcpConfigPath).toBe('/explicit-claude.json');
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
  test('persists the CLI-selected workspace root for co-located repository readers', () => {
    const home = tmp();
    const config = loadDaemonConfig(
      { home, workspacesDir: join(home, 'cli-workspaces') },
      { [ENV_VARS.workspacesDir]: join(home, 'env-workspaces') },
    );
    ensureStateDirs(statePaths(config.home, config.workspacesDir));
    const state = join(home, 'workspace-root.json');
    expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual({
      workspacesDir: config.workspacesDir,
    });
    expect(modeBits(state)).toBe(0o600);
  });

  test('workspace-root.json refuses a symlinked state file', () => {
    const home = tmp();
    const paths = statePaths(home);
    ensureStateDirs(paths);
    const state = join(home, 'workspace-root.json');
    const elsewhere = join(home, 'elsewhere.json');
    writeFileSync(elsewhere, 'original\n');
    rmSync(state);
    symlinkSync(elsewhere, state);

    expect(() => ensureStateDirs(paths)).toThrow(/symbolic link/);
    expect(lstatSync(state).isSymbolicLink()).toBe(true);
    expect(readFileSync(elsewhere, 'utf8')).toBe('original\n');
  });

  test('ensureStateDirs creates home + outbox/chat-sessions/homes/pi/workspaces', () => {
    const home = join(tmp(), 'cairn-home');
    const paths = statePaths(home);
    ensureStateDirs(paths);
    for (const dir of [
      paths.home,
      paths.outboxDir,
      paths.chatSessionsDir,
      paths.agentRuntimeDir,
      paths.workspacesDir,
    ]) {
      expect(existsSync(dir), dir).toBe(true);
    }
  });

  test('machine.json shape validation: bad token refused (64hex, r3 §1.3)', () => {
    const paths = statePaths(tmp());
    ensureStateDirs(paths);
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

  test('device.json 32hex generated and stable (r3 §1.3 device fingerprint)', () => {
    const paths = statePaths(tmp());
    ensureStateDirs(paths);
    const d1 = loadOrCreateDeviceJson(paths);
    expect(DEVICE_ID_PATTERN.test(d1.deviceId)).toBe(true);
    const d2 = loadOrCreateDeviceJson(paths);
    expect(d2.deviceId).toBe(d1.deviceId);
  });

  test('daemon.json {pid,startedAt,runner:"cli"}（r3 §1.3）', () => {
    const paths = statePaths(tmp());
    ensureStateDirs(paths);
    writeDaemonJson(paths, { pid: 4242, startedAt: 1, runner: 'cli' });
    expect(loadDaemonJson(paths)).toEqual({ pid: 4242, startedAt: 1, runner: 'cli' });
  });

  test('chat-sessions index: sessionId → sessionFile (continueSession resolution key)', () => {
    const paths = statePaths(tmp());
    ensureStateDirs(paths);
    recordSession(paths, 'sess-1', '/x/sessions/sess-1.jsonl');
    expect(resolveSessionFile(paths, 'sess-1')).toBe('/x/sessions/sess-1.jsonl');
    expect(resolveSessionFile(paths, 'nope')).toBeNull();
  });

  test.each([0o022, 0o000])(
    'ensureStateDirs yields 0o700 under umask %o (create + repair)',
    (mask) => {
      withUmask(mask, () => {
        const home = join(tmp(), 'cairn-home');
        const paths = statePaths(home);
        ensureStateDirs(paths);
        for (const dir of [
          paths.home,
          paths.outboxDir,
          paths.chatSessionsDir,
          paths.agentRuntimeDir,
          paths.workspacesDir,
        ]) {
          expect(modeBits(dir), dir).toBe(0o700);
        }

        chmodSync(paths.home, 0o755);
        chmodSync(paths.outboxDir, 0o755);
        ensureStateDirs(paths);
        expect(modeBits(paths.home)).toBe(0o700);
        expect(modeBits(paths.outboxDir)).toBe(0o700);
      });
    },
  );

  test.each([0o022, 0o000])(
    'saveMachineJson yields 0o600 under umask %o (create + repair overwrite)',
    (mask) => {
      withUmask(mask, () => {
        const paths = statePaths(tmp());
        ensureStateDirs(paths);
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

  test('device.json / daemon.json / session index are 0o600 under umask 022', () => {
    withUmask(0o022, () => {
      const paths = statePaths(tmp());
      ensureStateDirs(paths);
      loadOrCreateDeviceJson(paths);
      writeDaemonJson(paths, { pid: 1, startedAt: 1, runner: 'cli' });
      recordSession(paths, 'sess-1', '/x/s.jsonl');
      expect(modeBits(paths.deviceJson)).toBe(0o600);
      expect(modeBits(paths.daemonJson)).toBe(0o600);
      expect(modeBits(join(paths.chatSessionsDir, 'index.json'))).toBe(0o600);
    });
  });

  test('saveMachineJson refuses a symlinked machine.json (does not follow or chmod)', () => {
    const paths = statePaths(tmp());
    ensureStateDirs(paths);
    const target = join(paths.home, 'machine-target.json');
    writeFileSync(target, '{}\n', { mode: 0o644 });
    symlinkSync(target, paths.machineJson);
    expect(() => saveMachineJson(paths, sampleMachine)).toThrow(/symlink|ELOOP|symbolic link/i);
    expect(modeBits(target)).toBe(0o644);
    expect(lstatSync(paths.machineJson).isSymbolicLink()).toBe(true);
  });

  test('loadMachineJson still reads a legacy 0644 machine.json', () => {
    const paths = statePaths(tmp());
    ensureStateDirs(paths);
    writeFileSync(paths.machineJson, `${JSON.stringify(sampleMachine, null, 2)}\n`, {
      mode: 0o644,
    });
    chmodSync(paths.machineJson, 0o644);
    expect(loadMachineJson(paths)).toEqual(sampleMachine);
  });
});
