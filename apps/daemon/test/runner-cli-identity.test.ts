import { readFileSync } from 'node:fs';
import {
  AGENT_PERMISSION_COPY,
  PROXY_PROBE_LOG_CANON,
  WEB_RESEARCH_GUIDANCE,
  WORKSPACES_DIR_GUARD_CANON,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { buildProgram } from '../src/cli.js';
import { setupProxy } from '../src/proxy.js';
import { launchdManager } from '../src/runner-launch-agent.js';
import { systemdManager } from '../src/runner-service.js';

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
    const lines: string[] = [];
    const handle = setupProxy(
      { raw: (line: string) => lines.push(line) },
      { HTTPS_PROXY: 'http://proxy.example:8080' },
    );
    handle.reset();
    expect(lines).toEqual(['[cairn-runner] Proxy: http://proxy.example:8080']);
  });

  test('shared Runner copy names cairn-runner', () => {
    expect(WEB_RESEARCH_GUIDANCE).toContain('cairn-runner web-tools install');
    expect(WEB_RESEARCH_GUIDANCE).toContain('cairn-runner web-tools agent-reach --enable');
    expect(WEB_RESEARCH_GUIDANCE).toContain('cairn-runner web-tools agent-reach --disable');
    expect(WEB_RESEARCH_GUIDANCE).not.toContain(' cairn web-tools');
    expect(AGENT_PERMISSION_COPY.secrets).toContain('cairn-runner CLI');
    expect(AGENT_PERMISSION_COPY.secrets).not.toContain(' cairn CLI');
    expect(WORKSPACES_DIR_GUARD_CANON).toContain('cairn-runner refuses to start');
    expect(PROXY_PROBE_LOG_CANON).toBe('[cairn-runner] Proxy: <url>');
  });
});
