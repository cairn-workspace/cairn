import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { probeStdioMcpServer } from '../src/mcp/stdio-mcp-proxy.js';

const dir = mkdtempSync(join(tmpdir(), 'cairn-mcp-probe-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function script(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

describe('checking a stdio MCP server gives the owner a reason they can act on', () => {
  test('a missing command says which command is missing', async () => {
    const result = await probeStdioMcpServer({ slug: 'cua', command: '/nowhere/cua-driver' });
    expect(result).toEqual({ ok: false, reason: 'command not found: /nowhere/cua-driver' });
  });

  test('a server that exits says how it exited and the last line it printed', async () => {
    const crash = script(
      'crash.cjs',
      "process.stderr.write('\\u001b[33mWARN\\u001b[0m starting\\nFor direct MCP authorization, use CUA_DRIVER_PERMISSION_MODE environment variables\\n'); process.exit(1);",
    );
    const result = await probeStdioMcpServer({
      slug: 'cua',
      command: process.execPath,
      args: [crash],
    });
    expect(result).toEqual({
      ok: false,
      reason:
        'exited with code 1: For direct MCP authorization, use CUA_DRIVER_PERMISSION_MODE environment variables',
    });
  });

  test('a node server that cannot load its script names the missing module, not the node version', async () => {
    const result = await probeStdioMcpServer({
      slug: 'local',
      command: process.execPath,
      args: [join(dir, 'missing-server.js')],
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toMatch(
      /^exited with code 1: Error: Cannot find module '.*missing-server\.js'$/,
    );
  });

  test('an error headline wins over the detail lines printed after it', async () => {
    const resolver = script(
      'resolver.cjs',
      "process.stderr.write('error: No solution found when resolving tool dependencies\\n  cause: Because not-a-real-mcp was not found in the package registry\\n'); process.exit(1);",
    );
    const result = await probeStdioMcpServer({
      slug: 'uvx',
      command: process.execPath,
      args: [resolver],
    });
    expect(result).toEqual({
      ok: false,
      reason: 'exited with code 1: error: No solution found when resolving tool dependencies',
    });
  });

  test('a server that stops reading on its way out still says how it exited', async () => {
    const leaving = script(
      'leaving.cjs',
      `const fs = require('node:fs');
const buffer = Buffer.alloc(65536);
const msg = JSON.parse(buffer.toString('utf8', 0, fs.readSync(0, buffer)));
fs.closeSync(0);
fs.writeSync(1, JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'leaving', version: '1' } } }) + '\\n');
setTimeout(() => {
  fs.writeSync(2, 'error: licence expired\\n');
  process.exit(3);
}, 300);`,
    );
    const result = await probeStdioMcpServer({
      slug: 'leaving',
      command: process.execPath,
      args: [leaving],
    });
    expect(result.ok === false && result.reason).toContain(
      'exited with code 3: error: licence expired',
    );
  });

  test('a working server reports its tools', async () => {
    const server = script(
      'ok.cjs',
      `const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ok', version: '1' } } });
  else if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'navigate', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } }] } });
});`,
    );
    const result = await probeStdioMcpServer({
      slug: 'browser',
      command: process.execPath,
      args: [server],
    });
    expect(result).toEqual({
      ok: true,
      tools: [
        { name: 'navigate', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } },
      ],
    });
  });
});
