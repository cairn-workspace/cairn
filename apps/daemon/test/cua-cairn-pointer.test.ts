import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CuaDriverMcpClient } from '../src/machine/desktop/cua-driver-mcp.js';

const FAKE_DRIVER = `const { appendFileSync, readFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const note = (line) => appendFileSync(process.env.FAKE_LOG, line + '\\n');
const args = process.argv.slice(2);
if (args[0] === 'cursor-theme') {
  note('install ' + readFileSync(args[2]).length);
  process.exit(process.env.FAKE_INSTALL_FAILS === '1' ? 1 : 0);
}
const open = { type: 'object', additionalProperties: true, properties: {} };
const names = ['click', 'end_session', 'list_apps'];
if (process.env.FAKE_NO_THEMES !== '1') names.push('set_agent_cursor_theme', 'set_agent_cursor_motion', 'set_agent_cursor_badge');
const strict = { type: 'object', additionalProperties: false, properties: {} };
const tools = names.map((name) => ({ name, inputSchema: name === 'list_apps' ? strict : open }));
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  let result = {};
  if (method === 'tools/list') result = { tools };
  if (method === 'tools/call') {
    const a = params.arguments;
    note([params.name, a.session, a.theme_id, a.effects && JSON.stringify(a.effects), a.glide_duration_ms, a.show_session_label === false && 'no label'].filter(Boolean).join(' '));
    const failed = params.name === 'set_agent_cursor_theme' && process.env.FAKE_INSTALL_FAILS === '1';
    result = { isError: failed, content: [{ type: 'text', text: failed ? 'unknown theme' : 'done' }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
`;

describe('the Cairn pointer on cua sessions', () => {
  let dir: string;
  let client: CuaDriverMcpClient;
  const act = (tool: string, session: string | undefined, env: NodeJS.ProcessEnv = {}) =>
    client.callTool(
      {
        binary: join(dir, 'cua-driver'),
        platform: 'darwin',
        env: { ...process.env, FAKE_LOG: join(dir, 'log'), ...env },
      },
      tool,
      session === undefined ? {} : { session },
      { scopeKey: 'scope', signal: new AbortController().signal },
    );
  const log = () => readFileSync(join(dir, 'log'), 'utf8').trim().split('\n');
  const dressed = (session: string) => [
    `set_agent_cursor_theme ${session} org.cairne.cursor`,
    `set_agent_cursor_motion ${session} {"ripple":"on","squish":"on"} 240`,
    `set_agent_cursor_badge ${session} no label`,
  ];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cairn-pointer-'));
    const script = join(dir, 'driver.cjs');
    writeFileSync(script, FAKE_DRIVER);
    writeFileSync(
      join(dir, 'cua-driver'),
      `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    );
    chmodSync(join(dir, 'cua-driver'), 0o755);
    client = new CuaDriverMcpClient();
  });
  afterEach(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('installs once and dresses each session before its first action only', async () => {
    await act('click', 'a');
    await act('click', 'a');
    await act('click', 'b');
    const [install, ...rest] = log();
    expect(install).toMatch(/^install \d{4,}$/);
    expect(rest).toEqual([...dressed('a'), 'click a', 'click a', ...dressed('b'), 'click b']);
  });

  it('dresses a session again after it ended', async () => {
    await act('click', 'a');
    await act('end_session', 'a');
    await act('click', 'a');
    expect(log().slice(1)).toEqual([
      ...dressed('a'),
      'click a',
      'end_session a',
      ...dressed('a'),
      'click a',
    ]);
  });

  it('leaves tools without a session and drivers without themes alone', async () => {
    await act('list_apps', undefined);
    expect(log()).toEqual(['list_apps']);
    await client.close();
    await act('click', 'a', { FAKE_NO_THEMES: '1' });
    expect(log()).toEqual(['list_apps', 'click a']);
  });

  it('still acts when the pointer cannot be installed', async () => {
    await expect(act('click', 'a', { FAKE_INSTALL_FAILS: '1' })).resolves.toBe('done');
    await act('click', 'a', { FAKE_INSTALL_FAILS: '1' });
    expect(log().filter((line) => line.startsWith('install'))).toHaveLength(1);
    expect(log().filter((line) => line === 'click a')).toHaveLength(2);
  });
});
