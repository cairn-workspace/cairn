import { expect, test } from 'vitest';
import { buildHostToolsBridgeMcpServer } from '../src/mcp/mcp.js';

const DAY_SECONDS = 86_400;
const load = (path: string) =>
  import(new URL(`../node_modules/@botiverse/oar/dist/${path}`, import.meta.url).href);

const OURS = {
  name: 'cairn',
  type: 'http',
  origin: 'serveMcpTools',
  url: 'http://127.0.0.1:1/mcp',
} as const;
const OURS_OVER_STDIO = {
  ...buildHostToolsBridgeMcpServer({ runnerCommand: '/usr/bin/node', socketPath: '/tmp/a.sock' }),
  name: 'bridge',
};
const THEIRS_OVER_STDIO = { name: 'local', command: '/usr/bin/true' };
const THEIRS = { name: 'other', type: 'http', url: 'https://example.com/mcp' } as const;

test('pi waits a day for a host tool, so a question is still open when the owner comes back', async () => {
  const { piMcpServerConfig } = await load('runtimes/pi/mcp.js');
  expect(piMcpServerConfig(OURS).timeout).toBe(DAY_SECONDS);
  expect(piMcpServerConfig(OURS_OVER_STDIO).timeout).toBe(DAY_SECONDS);
  expect(piMcpServerConfig(THEIRS_OVER_STDIO).timeout).toBeUndefined();
  expect(piMcpServerConfig(THEIRS).timeout).toBeUndefined();
});

test('codex waits a day for a host tool too', async () => {
  const { codexMcpServersConfig } = await load('runtimes/codex/open.js');
  const config = codexMcpServersConfig([OURS, OURS_OVER_STDIO, THEIRS, THEIRS_OVER_STDIO]);
  expect(config.cairn.tool_timeout_sec).toBe(DAY_SECONDS);
  expect(config.bridge.tool_timeout_sec).toBe(DAY_SECONDS);
  expect(config.local.tool_timeout_sec).toBeUndefined();
  expect(config.other.tool_timeout_sec).toBeUndefined();
});
