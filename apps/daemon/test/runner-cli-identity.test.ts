import { readFileSync } from 'node:fs';
import {
  AGENT_PERMISSION_COPY,
  PROXY_PROBE_LOG_CANON,
  WORKSPACES_DIR_GUARD_CANON,
} from '@cairn/shared';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { describe, expect, test } from 'vitest';
import { buildProgram } from '../src/cli.js';
import { followTerminalProxy } from '../src/machine/proxy.js';
import { launchdManager } from '../src/machine/runner-launch-agent.js';
import { systemdManager } from '../src/machine/runner-service.js';

describe('Runner CLI name', () => {
  test('package bin exposes cairn-runner and no cairn alias', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      bin?: Record<string, string>;
    };
    expect(pkg.bin).toEqual({ 'cairn-runner': 'dist/cli.mjs' });
  });

  test('the Runner command surface is named cairn-runner', () => {
    const program = buildProgram();
    expect(program.name()).toBe('cairn-runner');
    expect(program.description()).toContain('cairn-runner');
  });

  test('Runner service hints and the proxy log prefix use cairn-runner', () => {
    expect(systemdManager.logsHint('cairn-daemon.service')).toContain('`cairn-runner logs`');
    expect(systemdManager.logsHint('cairn-daemon.service')).not.toContain('`cairn logs`');
    expect(launchdManager.logsHint('app.cairn.runner')).toContain('`cairn-runner logs`');
    expect(launchdManager.logsHint('app.cairn.runner')).not.toContain('`cairn logs`');
    const original = getGlobalDispatcher();
    try {
      expect(
        followTerminalProxy('https://cairn.example.com', {
          HTTPS_PROXY: 'http://user:secret@proxy.example:8080',
        }),
      ).toBe('[cairn-runner] Proxy: http://proxy.example:8080');
    } finally {
      setGlobalDispatcher(original);
    }
  });

  test('shared Runner copy names cairn-runner', () => {
    expect(AGENT_PERMISSION_COPY.secrets).toContain('cairn-runner CLI');
    expect(AGENT_PERMISSION_COPY.secrets).not.toContain(' cairn CLI');
    expect(WORKSPACES_DIR_GUARD_CANON).toContain('cairn-runner refuses to start');
    expect(PROXY_PROBE_LOG_CANON).toBe('[cairn-runner] Proxy: <url>');
  });
});
