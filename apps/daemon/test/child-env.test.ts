import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { childEnv } from '../src/machine/child-env.js';
import { runWorkspaceHook } from '../src/workspace/hooks.js';
import { testTempDir } from './test-temp-dir.js';

const CAIRN_INTERNAL_ENV = {
  CAIRN_TOKEN: 'daemon-token',
  CAIRN_API_KEY: 'daemon-api-key',
  CAIRN_MACHINE_TOKEN: 'host-machine-token',
  CAIRN_GIT_CRED_PASSWORD: 'host-git-password',
  CAIRN_OTEL_ENDPOINT: 'http://collector',
  OTEL_EXPORTER_OTLP_HEADERS: 'auth=x',
};

const HOST_USER_ENV = {
  GH_TOKEN: 'host-gh-token',
  GITHUB_TOKEN: 'host-github-token',
  GH_CONFIG_DIR: '/Users/dev/.config/gh',
  ANTHROPIC_API_KEY: 'host-anthropic-key',
  AWS_SECRET_ACCESS_KEY: 'host-aws-secret',
  OPENAI_API_KEY: 'host-openai-key',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'credential.helper',
  GIT_CONFIG_VALUE_0: 'osxkeychain',
};

const PARENT = {
  PATH: '/usr/bin:/bin',
  HOME: '/home/daemon',
  USER: 'daemon',
  LANG: 'en_US.UTF-8',
  TMPDIR: '/tmp/daemon',
  LC_ALL: 'en_US.UTF-8',
  SSH_AUTH_SOCK: '/tmp/ssh.sock',
  SSH_AGENT_PID: '1234',
  HTTP_PROXY: 'http://proxy:3128',
  ...CAIRN_INTERNAL_ENV,
  ...HOST_USER_ENV,
};

afterEach(() => vi.unstubAllEnvs());

function _envOutput(env: Record<string, string>): Record<string, string> {
  const spawned = spawnSync('env', [], { env, encoding: 'utf8' });
  expect(spawned.error).toBeUndefined();
  return Object.fromEntries(
    spawned.stdout
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)] as const;
      }),
  );
}

describe('childEnv', () => {
  test('inherits host env including git/gh credentials while stripping Cairn internal keys', () => {
    const env = childEnv({ STEP_VALUE: 'step', PATH: '/step/bin' }, PARENT);
    for (const key of Object.keys(CAIRN_INTERNAL_ENV)) expect(env[key]).toBeUndefined();
    for (const [key, value] of Object.entries(HOST_USER_ENV)) expect(env[key]).toBe(value);
    expect(env.STEP_VALUE).toBe('step');
    expect(env.PATH).toBe('/step/bin');
    expect(env.HOME).toBe('/home/daemon');
    expect(env.LANG).toBe('en_US.UTF-8');
    expect(env.LC_ALL).toBe('en_US.UTF-8');
    expect(env.SSH_AUTH_SOCK).toBe('/tmp/ssh.sock');
    expect(env.SSH_AGENT_PID).toBe('1234');
    expect(env.HTTP_PROXY).toBe('http://proxy:3128');
  });

  test('an undefined extra removes an inherited key', () => {
    expect(childEnv({ HOME: undefined }, PARENT).HOME).toBeUndefined();
  });

  test('preserves login-shell toolchain variables without leaking daemon credentials', () => {
    const toolchainParent = {
      ...PARENT,
      FNM_DIR: '/home/daemon/.local/share/fnm',
      FNM_MULTISHELL_PATH: '/home/daemon/.local/state/fnm_multishells/1',
      NVM_DIR: '/home/daemon/.nvm',
      VOLTA_HOME: '/home/daemon/.volta',
      PNPM_HOME: '/home/daemon/.local/share/pnpm',
      HOMEBREW_PREFIX: '/opt/homebrew',
      MISE_DATA_DIR: '/home/daemon/.local/share/mise',
      GOPATH: '/home/daemon/go',
      CARGO_HOME: '/home/daemon/.cargo',
      PYENV_ROOT: '/home/daemon/.pyenv',
    };
    const env = childEnv({}, toolchainParent);
    expect(env.FNM_DIR).toBe('/home/daemon/.local/share/fnm');
    expect(env.FNM_MULTISHELL_PATH).toBe('/home/daemon/.local/state/fnm_multishells/1');
    expect(env.NVM_DIR).toBe('/home/daemon/.nvm');
    expect(env.VOLTA_HOME).toBe('/home/daemon/.volta');
    expect(env.PNPM_HOME).toBe('/home/daemon/.local/share/pnpm');
    expect(env.HOMEBREW_PREFIX).toBe('/opt/homebrew');
    expect(env.MISE_DATA_DIR).toBe('/home/daemon/.local/share/mise');
    expect(env.GOPATH).toBe('/home/daemon/go');
    expect(env.CARGO_HOME).toBe('/home/daemon/.cargo');
    expect(env.PYENV_ROOT).toBe('/home/daemon/.pyenv');
    for (const key of Object.keys(CAIRN_INTERNAL_ENV)) expect(env[key]).toBeUndefined();
  });
});

describe('spawn sites', () => {
  test('a workspace hook inherits host git/gh credentials and explicit hosted credentials', async () => {
    vi.stubEnv('GH_TOKEN', 'host-gh-token');
    vi.stubEnv('CAIRN_TOKEN', 'daemon-secret');
    const root = testTempDir('cairn-hook-env-');
    const script = join(root, '.agents');
    mkdirSync(script, { recursive: true });
    writeFileSync(join(script, 'setup'), '#!/bin/sh\nenv\n');
    chmodSync(join(script, 'setup'), 0o755);
    const note = await runWorkspaceHook({
      cwd: root,
      name: 'setup',
      credentials: {
        username: 'x-access-token',
        password: 'step-password',
        url: 'http://127.0.0.1:3000/git/acme/widgets.git',
      },
      timeoutMs: 15_000,
      log: () => {},
    });
    const seen = envOutputFromText(note?.output ?? '');
    expect(seen.GH_TOKEN).toBe('host-gh-token');
    expect(seen.CAIRN_TOKEN).toBeUndefined();
    expect(seen.CAIRN_GIT_CRED_PASSWORD).toBe('step-password');
    expect(seen.GIT_CONFIG_COUNT).toBe('2');
    expect(seen.PATH).toBe(process.env.PATH);
    expect(seen.HOME).toBe(process.env.HOME);
  });
});

function envOutputFromText(text: string): Record<string, string> {
  return Object.fromEntries(
    text
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)] as const;
      }),
  );
}
