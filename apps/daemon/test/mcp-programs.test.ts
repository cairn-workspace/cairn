import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeStdioMcpServer } from '@cairn/oar-runtime/stdio-mcp-proxy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withRunnerProgram } from '../src/sync/mcp-programs.js';

const FAKE_CUA_DRIVER = `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'cua-driver', version: '0' } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'get_desktop_state', inputSchema: { type: 'object' } }] } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`;

const homes: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function runnerHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'mcp-programs-'));
  homes.push(home);
  return home;
}

describe('MCP programs on a runner', () => {
  it("starts a cua-driver entry imported from another machine's path with this runner's own cua-driver", async () => {
    const home = runnerHome();
    const binary = join(home, 'cua-driver');
    writeFileSync(binary, FAKE_CUA_DRIVER);
    chmodSync(binary, 0o755);
    vi.stubEnv('CUA_DRIVER_BINARY', binary);

    const spec = withRunnerProgram(
      {
        slug: 'cua-driver',
        command: '/Users/someone-else/.local/bin/cua-driver',
        args: ['mcp'],
        env: {},
      },
      home,
    );

    expect(spec.command).toBe(binary);
    expect(await probeStdioMcpServer(spec, { timeoutMs: 20_000 })).toMatchObject({
      ok: true,
      tools: [{ name: 'get_desktop_state' }],
    });
  });

  it('says plainly when this runner has no cua-driver', async () => {
    vi.stubEnv('CUA_DRIVER_BINARY', join(runnerHome(), 'missing'));

    const spec = withRunnerProgram(
      {
        slug: 'cua-driver',
        command: '/Users/someone-else/.local/bin/cua-driver',
        args: ['mcp'],
        env: {},
      },
      runnerHome(),
    );

    expect(spec.command).toBe('cua-driver');
    expect(await probeStdioMcpServer(spec, { timeoutMs: 20_000 })).toEqual({
      ok: false,
      reason: 'command not found: cua-driver',
    });
  });

  it('leaves launcher commands as they are', () => {
    const spec = { slug: 'playwright', command: 'npx', args: ['@playwright/mcp@latest'], env: {} };
    expect(withRunnerProgram(spec, runnerHome())).toBe(spec);
  });
});
