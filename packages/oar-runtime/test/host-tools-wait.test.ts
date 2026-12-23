import { expect, test } from 'vitest';

const DAY_SECONDS = 86_400;
const load = (path: string) =>
  import(new URL(`../node_modules/@botiverse/oar/dist/${path}`, import.meta.url).href);

const OURS = {
  name: 'cairn',
  type: 'http',
  origin: 'serveMcpTools',
  url: 'http://127.0.0.1:1/mcp',
} as const;
const THEIRS = { name: 'other', type: 'http', url: 'https://example.com/mcp' } as const;

test('pi waits a day for a host tool, so a question is still open when the owner comes back', async () => {
  const { piMcpServerConfig } = await load('runtimes/pi/mcp.js');
  expect(piMcpServerConfig(OURS).timeout).toBe(DAY_SECONDS);
  expect(piMcpServerConfig(THEIRS).timeout).toBeUndefined();
});

test('codex waits a day for a host tool too', async () => {
  const { codexMcpServersConfig } = await load('runtimes/codex/open.js');
  const config = codexMcpServersConfig([OURS, THEIRS]);
  expect(config.cairn.tool_timeout_sec).toBe(DAY_SECONDS);
  expect(config.other.tool_timeout_sec).toBeUndefined();
});
