import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  applyLoginShellEnv,
  applyShellEnvironment,
  discoverShellEnvironment,
  SHELL_ENV_RESOLVED_VAR,
  sanitizeWorkerEnvironment,
} from '../src/node/shell-env.js';

function applyOarOverlay(
  base: Readonly<Record<string, string | undefined>>,
  overlay: Readonly<Record<string, string | null>>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) merged[key] = value;
  }
  for (const [key, value] of Object.entries(overlay)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

describe('shell-env (backed by upstream shell-env)', () => {
  test('discoverShellEnvironment merges allow-listed vars and strips AppImage mount paths', async () => {
    const result = await discoverShellEnvironment({
      platform: 'linux',
      env: {
        PATH: '/tmp/.mount_cairn/usr/bin:/usr/bin',
        APPIMAGE: '/tmp/cairn.AppImage',
        APPDIR: '/tmp/.mount_cairn',
        HOME: '/home/tester',
      },
      loadShellEnv: async () => ({
        PATH: '/opt/homebrew/bin:/usr/local/bin',
        SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
        PNPM_HOME: '/home/tester/.local/share/pnpm',
        UNRELATED_SECRET: 'should-not-be-copied',
      }),
    });

    expect(result.prepared).toBe(true);
    expect(result.fromUserShell).toBe(true);
    expect(result.fromCache).toBe(false);
    expect(result.patch).toEqual({
      PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      PNPM_HOME: '/home/tester/.local/share/pnpm',
    });
    expect(result.patch.UNRELATED_SECRET).toBeUndefined();
  });

  test('proxy settings are taken from the terminal in either case', async () => {
    const proxies = {
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      https_proxy: 'http://127.0.0.1:7890',
      http_proxy: 'http://127.0.0.1:7890',
      no_proxy: 'example.com',
    };
    const result = await discoverShellEnvironment({
      platform: 'darwin',
      env: {},
      loadShellEnv: async () => proxies,
    });
    expect(result.patch).toEqual(proxies);
  });

  test('discoverShellEnvironment warns and returns empty patch when shellEnv throws', async () => {
    const warnings: string[] = [];
    const result = await discoverShellEnvironment({
      platform: 'darwin',
      env: { PATH: '/usr/bin' },
      loadShellEnv: async () => {
        throw new Error('shell timed out');
      },
      onWarn: (message) => warnings.push(message),
    });

    expect(result.prepared).toBe(false);
    expect(result.patch).toEqual({});
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('shell timed out');
  });

  test('applyLoginShellEnv respects onlyWhenNonTty and SHELL_ENV_RESOLVED_VAR idempotency', async () => {
    const ttyEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    const skipped = await applyLoginShellEnv({
      env: ttyEnv,
      platform: 'linux',
      onlyWhenNonTty: true,
      isTty: true,
      loadShellEnv: async () => {
        throw new Error('should not be called on TTY');
      },
    });
    expect(skipped).toBe(false);
    expect(ttyEnv[SHELL_ENV_RESOLVED_VAR]).toBe('1');

    const nonTtyEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    const applied = await applyLoginShellEnv({
      env: nonTtyEnv,
      platform: 'linux',
      onlyWhenNonTty: true,
      isTty: false,
      loadShellEnv: async () => ({ LANG: 'en_US.UTF-8', PATH: '/usr/local/bin:/usr/bin' }),
    });
    expect(applied).toBe(true);
    expect(nonTtyEnv.LANG).toBe('en_US.UTF-8');
    expect(nonTtyEnv.PATH).toBe('/usr/local/bin:/usr/bin');
    expect(nonTtyEnv[SHELL_ENV_RESOLVED_VAR]).toBe('1');

    const second = await applyLoginShellEnv({
      env: nonTtyEnv,
      platform: 'linux',
      onlyWhenNonTty: true,
      isTty: false,
    });
    expect(second).toBe(false);
  });

  test.each([
    ['win32', 'C:\\bin;C:\\cairn-overlay-old\\bin;D:\\tools', 'C:\\bin;D:\\tools'],
    ['linux', '/bin:/tmp/cairn-overlay-old/bin:/opt/tools', '/bin:/opt/tools'],
    ['darwin', '/bin:/tmp/cairn-overlay-old/bin:/opt/tools', '/bin:/opt/tools'],
  ] as const)(
    'strips stale paths before skipping login on %s',
    async (platform, PATH, expected) => {
      const env = { PATH, [SHELL_ENV_RESOLVED_VAR]: '1' };
      expect(await applyLoginShellEnv({ platform, env })).toBe(false);
      expect(env.PATH).toBe(expected);
    },
  );

  test('applyShellEnvironment replaces case-insensitive PATH keys on win32', () => {
    const winEnv: NodeJS.ProcessEnv = { Path: 'C:\\Windows\\System32' };
    applyShellEnvironment(winEnv, { PATH: 'C:\\tools;C:\\Windows\\System32' }, 'win32');
    expect(winEnv.Path).toBeUndefined();
    expect(winEnv.PATH).toBe('C:\\tools;C:\\Windows\\System32');
  });
});

describe('sanitizeWorkerEnvironment', () => {
  test('emits null tombstones for stripped host keys while preserving OAR_SUBAGENT_DEPTH and SSH_AUTH_SOCK', () => {
    const hostEnv: Record<string, string> = {
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/home/worker',
      OAR_SUBAGENT_DEPTH: '2',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      CAIRN_HOME: '/home/host/.cairn',
      CAIRN_AUTH_TOKEN: 'host-token',
      CAIRN_SHELL_ENV_RESOLVED: '1',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318',
      OTEL_EXPORTER_OTLP_HEADERS: 'authorization=secret',
      CLAUDECODE: '1',
      CLAUDE_CONFIG_DIR: '/home/host/.claude',
      CODEX_HOME: '/home/host/.codex',
      ANTHROPIC_API_KEY: 'sk-ant-host',
      OPENAI_API_KEY: 'sk-openai-host',
      GEMINI_API_KEY: 'AIza-host',
      GOOGLE_APPLICATION_CREDENTIALS: '/home/host/gcp.json',
    };

    const overlay = sanitizeWorkerEnvironment(hostEnv, {
      GRANTED_ENV_VAR: 'safe-value',
      OPENAI_API_KEY: 'sk-explicitly-granted',
    });

    expect(overlay).toEqual({
      CAIRN_HOME: null,
      CAIRN_AUTH_TOKEN: null,
      CAIRN_SHELL_ENV_RESOLVED: null,
      OTEL_EXPORTER_OTLP_ENDPOINT: null,
      OTEL_EXPORTER_OTLP_HEADERS: null,
      CLAUDECODE: null,
      CLAUDE_CONFIG_DIR: null,
      CODEX_HOME: null,
      ANTHROPIC_API_KEY: null,
      GEMINI_API_KEY: null,
      GOOGLE_APPLICATION_CREDENTIALS: null,
      GRANTED_ENV_VAR: 'safe-value',
      OPENAI_API_KEY: 'sk-explicitly-granted',
    });
    expect('OAR_SUBAGENT_DEPTH' in overlay).toBe(false);
    expect('SSH_AUTH_SOCK' in overlay).toBe(false);

    const childEnv = applyOarOverlay(hostEnv, overlay);
    const spawned = spawnSync(
      process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
      { env: childEnv, encoding: 'utf8' },
    );
    expect(spawned.status).toBe(0);
    const actual = JSON.parse(spawned.stdout) as Record<string, string | undefined>;
    expect(actual.OAR_SUBAGENT_DEPTH).toBe('2');
    expect(actual.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock');
    expect(actual.GRANTED_ENV_VAR).toBe('safe-value');
    expect(actual.OPENAI_API_KEY).toBe('sk-explicitly-granted');
    for (const stripped of [
      'CAIRN_HOME',
      'CAIRN_AUTH_TOKEN',
      'CAIRN_SHELL_ENV_RESOLVED',
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'OTEL_EXPORTER_OTLP_HEADERS',
      'CLAUDECODE',
      'CLAUDE_CONFIG_DIR',
      'CODEX_HOME',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'GOOGLE_APPLICATION_CREDENTIALS',
    ]) {
      expect(actual[stripped]).toBeUndefined();
    }
  });

  test('ignores reserved isolation and system env names in extraEnv', () => {
    const hostEnv: Record<string, string> = {
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/home/worker',
      CAIRN_AUTH_TOKEN: 'host-token',
      CLAUDE_CONFIG_DIR: '/home/host/.claude',
    };

    const overlay = sanitizeWorkerEnvironment(hostEnv, {
      CAIRN_AUTH_TOKEN: 'x',
      HOME: '/evil',
      PATH: '/evil/bin',
      CLAUDE_CONFIG_DIR: '/evil/claude',
      SAFE_USER_VAR: 'ok',
    });

    expect(overlay.CAIRN_AUTH_TOKEN).toBeNull();
    expect(overlay.CLAUDE_CONFIG_DIR).toBeNull();
    expect(overlay.HOME).toBeUndefined();
    expect(overlay.PATH).toBeUndefined();
    expect(overlay.SAFE_USER_VAR).toBe('ok');
  });

  test('passes runner-owned worker CAIRN_* keys in extraEnv while still blocking host CAIRN_* and plaintext password/auth overrides', () => {
    const hostEnv: Record<string, string> = {
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/home/worker',
      CAIRN_HOME: '/home/host/.cairn-runner',
      CAIRN_AUTH_TOKEN: 'host-secret-token',
      CAIRN_GIT_CRED_FILE: '/host/stale/token-file',
    };

    const overlay = sanitizeWorkerEnvironment(hostEnv, {
      CAIRN_AUTH_TOKEN: 'forged-token',
      CAIRN_HOME: '/forged/home',
      CAIRN_GIT_CRED_PASSWORD: 'plaintext-password-rejected',
      CAIRN_GIT_CRED_PROTOCOL: 'https',
      CAIRN_GIT_CRED_HOST: 'github.com',
      CAIRN_GIT_CRED_USERNAME: 'x-access-token',
      CAIRN_GIT_CRED_FILE: '/tmp/cairn-session/git-token',
      CAIRN_TASK_TITLE: 'Ship directory reorg',
      CAIRN_HELPER_DEPTH: '1',
      CAIRN_PARENT_SESSION_ID: 'sess-parent-1',
      CAIRN_SHARED_READONLY_HELPER: '1',
      CAIRN_PORT_BASE: '10020',
      CAIRN_PORT_END: '10029',
      CAIRN_PORT_RANGE: '10020-10029',
      HOME: '/evil',
      PATH: '/evil/bin',
    });

    expect(overlay.CAIRN_AUTH_TOKEN).toBeNull();
    expect(overlay.CAIRN_HOME).toBeNull();
    expect('CAIRN_GIT_CRED_PASSWORD' in overlay).toBe(false);
    expect(overlay.HOME).toBeUndefined();
    expect(overlay.PATH).toBeUndefined();

    const childEnv = applyOarOverlay(hostEnv, overlay);
    expect(childEnv.CAIRN_AUTH_TOKEN).toBeUndefined();
    expect(childEnv.CAIRN_HOME).toBeUndefined();
    expect(childEnv.CAIRN_GIT_CRED_PASSWORD).toBeUndefined();
    expect(childEnv.CAIRN_GIT_CRED_PROTOCOL).toBe('https');
    expect(childEnv.CAIRN_GIT_CRED_HOST).toBe('github.com');
    expect(childEnv.CAIRN_GIT_CRED_USERNAME).toBe('x-access-token');
    expect(childEnv.CAIRN_GIT_CRED_FILE).toBe('/tmp/cairn-session/git-token');
    expect(childEnv.CAIRN_TASK_TITLE).toBe('Ship directory reorg');
    expect(childEnv.CAIRN_HELPER_DEPTH).toBe('1');
    expect(childEnv.CAIRN_PARENT_SESSION_ID).toBe('sess-parent-1');
    expect(childEnv.CAIRN_SHARED_READONLY_HELPER).toBe('1');
    expect(childEnv.CAIRN_PORT_BASE).toBe('10020');
    expect(childEnv.CAIRN_PORT_END).toBe('10029');
    expect(childEnv.CAIRN_PORT_RANGE).toBe('10020-10029');
  });

  test('strips runner launch-directory, git, and harness env vars so a worker shell starts cleanly in its worktree', () => {
    const foreignCheckout = '/tmp/foreign-checkout/integration';
    const hostEnv: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: '/home/worker',
      PWD: foreignCheckout,
      OLDPWD: foreignCheckout,
      INIT_CWD: foreignCheckout,
      PNPM_SCRIPT_SRC_DIR: `${foreignCheckout}/apps/daemon`,
      npm_package_json: `${foreignCheckout}/apps/daemon/package.json`,
      npm_lifecycle_event: 'start',
      npm_config_local_prefix: foreignCheckout,
      GIT_DIR: `${foreignCheckout}/.git`,
      GIT_WORK_TREE: foreignCheckout,
      GIT_COMMON_DIR: `${foreignCheckout}/.git`,
      GIT_INDEX_FILE: `${foreignCheckout}/.git/index`,
      GIT_PREFIX: 'apps/daemon/',
      CAIRN_JOURNEY_REPO: foreignCheckout,
    };

    const overlay = sanitizeWorkerEnvironment(hostEnv);
    for (const key of [
      'PWD',
      'OLDPWD',
      'INIT_CWD',
      'PNPM_SCRIPT_SRC_DIR',
      'npm_package_json',
      'npm_lifecycle_event',
      'npm_config_local_prefix',
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_COMMON_DIR',
      'GIT_INDEX_FILE',
      'GIT_PREFIX',
      'CAIRN_JOURNEY_REPO',
    ]) {
      expect(overlay[key]).toBeNull();
    }

    const worktreeDir = mkdtempSync(join(tmpdir(), 'cairn-worker-env-'));
    try {
      const childEnv = applyOarOverlay(hostEnv, overlay);
      const pwd = process.platform === 'win32' ? 'pwd -W' : 'pwd';
      const spawned = spawnSync(
        'sh',
        ['-c', `printf "%s\\n%s\\n%s" "$(${pwd})" "$OLDPWD" "$CAIRN_JOURNEY_REPO"`],
        { cwd: worktreeDir, env: childEnv, encoding: 'utf8' },
      );
      expect(spawned.status).toBe(0);
      const [reportedPwd, reportedOldpwd, reportedJourneyRepo] = spawned.stdout.split('\n');
      expect(realpathSync.native(reportedPwd ?? '')).toBe(realpathSync.native(worktreeDir));
      expect(reportedOldpwd).toBe('');
      expect(reportedJourneyRepo).toBe('');
    } finally {
      rmSync(worktreeDir, { recursive: true, force: true });
    }
  });
});
