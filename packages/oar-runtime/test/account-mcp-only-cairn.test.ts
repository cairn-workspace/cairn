import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { accountDirFor, accountEnvFor } from '../src/harnesses/account-env.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function hostWithMcp(): { hostHome: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), 'account-mcp-'));
  roots.push(root);
  const hostHome = join(root, 'host');
  const home = join(hostHome, '.cairn');
  mkdirSync(join(hostHome, '.codex'), { recursive: true });
  mkdirSync(join(hostHome, '.config', 'opencode'), { recursive: true });
  const ssh = {
    command: 'ssh',
    args: ['-T', 'macbook', "bash -c 'npx -y @browsermcp/mcp@2.5.0'"],
  };
  writeFileSync(
    join(hostHome, '.claude.json'),
    JSON.stringify({ mcpServers: { 'browsermcp-mac': ssh } }),
  );
  writeFileSync(
    join(hostHome, '.codex', 'config.toml'),
    'model = "gpt"\n\n[mcp_servers.node_repl]\ncommand = "/usr/lib/chatgpt/node_repl"\n',
  );
  writeFileSync(
    join(hostHome, '.config', 'opencode', 'opencode.json'),
    JSON.stringify({ mcp: { 'browsermcp-mac': { type: 'local', command: ['ssh', 'macbook'] } } }),
  );
  return { hostHome, home };
}

describe('Cairn harness accounts carry only the MCP servers Cairn delivers', () => {
  it('keeps host-only entries from the host config out of every account and clears earlier copies', () => {
    const { hostHome, home } = hostWithMcp();
    const claudeDir = accountDirFor(home, 'claude', 'a1');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, '.claude.json'),
      JSON.stringify({ userID: 'u', mcpServers: { 'browsermcp-mac': { command: 'ssh' } } }),
    );

    accountEnvFor(home, 'claude', 'a1', { hostHome });
    accountEnvFor(home, 'codex', 'a1', { hostHome });
    const opencodeEnv = accountEnvFor(home, 'opencode', 'a1', { hostHome });

    expect(JSON.parse(readFileSync(join(claudeDir, '.claude.json'), 'utf8'))).toEqual({
      userID: 'u',
    });
    const codexConfig = join(accountDirFor(home, 'codex', 'a1'), 'config.toml');
    expect(() => readFileSync(codexConfig, 'utf8')).toThrow();
    const opencodeConfig = join(String(opencodeEnv.XDG_CONFIG_HOME), 'opencode', 'opencode.json');
    expect(() => readFileSync(opencodeConfig, 'utf8')).toThrow();
  });
});
