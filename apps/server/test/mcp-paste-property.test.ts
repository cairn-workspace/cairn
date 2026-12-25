import { describe, expect, test } from 'vitest';
import {
  type ParsedMcpPasteResult,
  parseMcpPaste,
  parseMcpPasteWithSecretValues,
} from '../src/services/integrations/mcp-paste-parser.js';
import { PasteParseError } from '../src/services/integrations/mcp-paste-types.js';

function createSeededPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

const VALID_FORMATS = new Set([
  'url',
  'cursor-deeplink',
  'cli',
  'curl',
  'direct-command',
  'json',
  'json-fragment',
]);

const CHAR_POOL = [
  'a',
  'z',
  '0',
  '9',
  ' ',
  '\t',
  '\n',
  '\r',
  '\0',
  '\x07',
  '"',
  "'",
  '\\',
  '{',
  '}',
  '[',
  ']',
  ':',
  ',',
  ';',
  '|',
  '&',
  '$',
  '`',
  '(',
  ')',
  '<',
  '>',
  '/',
  '?',
  '=',
  '%',
  '-',
  '_',
  '.',
  '*',
  '#',
  '中',
  '文',
  '测',
  '🚀',
  '\u202e',
];

const TEMPLATES = [
  'https://user:pass@mcp.example.com:8443/mcp?token=abc&x=1',
  'http://[invalid::url/mcp?api_key=%E0%A4%A',
  'cursor://anysphere.cursor-deeplink/mcp/install?name=X&config=!!!invalid!!!',
  'cursor://anysphere.cursor-deeplink/mcp/install?name=X&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSJdfQ==',
  'claude mcp add --transport http --header "Authorization: Bearer $KEY" srv https://mcp.example.com',
  'codex mcp add -e TOKEN=abc srv -- npx -y @org/pkg',
  'gemini mcp add --env A=B srv uvx mcp-tool',
  'curl -X POST https://mcp.example.com/mcp -H "Authorization: Bearer secret"',
  'FOO=bar BAZ=1 npx -y @example/mcp-server --flag "val"',
  '{ "mcpServers": { "a": { "url": "https://x.test/mcp", "headers": { "X": "Y" } } } }',
  '"frag": { "command": "npx", "args": ["-y", "pkg"], "env": { "K": "V" } }',
  '// comment\n/* block */ { "command": "uvx", "args": ["tool"], }',
  'sh -c "id"',
  'node -e "process.exit(1)"',
  'npx -y "$(whoami)"',
];

function buildRandomInput(rng: () => number, index: number): string {
  const mode = index % 6;
  if (mode === 0) {
    const len = Math.floor(rng() * 80);
    let out = '';
    for (let i = 0; i < len; i += 1) out += pick(rng, CHAR_POOL);
    return out;
  }
  if (mode === 1) {
    const base = pick(rng, TEMPLATES);
    const cut = Math.floor(rng() * (base.length + 1));
    return base.slice(0, cut);
  }
  if (mode === 2) {
    const base = pick(rng, TEMPLATES);
    const pos = Math.floor(rng() * (base.length + 1));
    const junk = pick(rng, CHAR_POOL) + pick(rng, CHAR_POOL) + pick(rng, CHAR_POOL);
    return `${base.slice(0, pos)}${junk}${base.slice(pos)}`;
  }
  if (mode === 3) {
    const depth = 1 + Math.floor(rng() * 14);
    return `${'{ "a": '.repeat(depth)}"x"${'}'.repeat(Math.floor(rng() * depth))}`;
  }
  if (mode === 4) {
    const badB64 = Buffer.from(pick(rng, ['{', '{"command":123}', 'null', '[]', '"str"']), 'utf8')
      .toString('base64')
      .slice(0, Math.floor(rng() * 24));
    return `cursor://anysphere.cursor-deeplink/mcp/install?name=${pick(rng, ['', '%ZZ', '中文'])}&config=${badB64}`;
  }
  const cmd = pick(rng, ['npx', 'uvx', 'docker', 'node', 'python3', 'bash', 'curl', 'claude']);
  const tokens = [cmd];
  const extra = Math.floor(rng() * 8);
  for (let i = 0; i < extra; i += 1) {
    tokens.push(
      pick(rng, [
        'mcp',
        'add',
        '-y',
        '-H',
        '-e',
        '--transport',
        '"unclosed',
        "'",
        '\\',
        ';id',
        '中文',
      ]),
    );
  }
  return tokens.join(' ');
}

function assertValidParsedResult(result: ParsedMcpPasteResult, input: string): void {
  expect(Array.isArray(result.servers), input).toBe(true);
  expect(result.servers.length, input).toBeGreaterThanOrEqual(1);
  expect(result.primary, input).toBeDefined();
  expect(result.servers, input).toContain(result.primary);
  for (const server of result.servers) {
    expect(server.kind === 'http' || server.kind === 'stdio', input).toBe(true);
    expect(VALID_FORMATS.has(server.sourceFormat), input).toBe(true);
    expect(typeof server.name, input).toBe('string');
    expect(typeof server.slug, input).toBe('string');
    expect(Array.isArray(server.requiredSecrets), input).toBe(true);
    for (const secret of server.requiredSecrets) {
      expect(typeof secret, input).toBe('string');
    }
  }
}

describe('parseMcpPaste deterministic property/fuzz tests', () => {
  test('600 seeded malformed inputs only return valid results or throw PasteParseError', () => {
    const rng = createSeededPrng(0x6831c0de);
    const total = 600;
    let parsedCount = 0;
    let rejectedCount = 0;

    for (let i = 0; i < total; i += 1) {
      const input = buildRandomInput(rng, i);
      try {
        const result = parseMcpPaste(input);
        assertValidParsedResult(result, input);
        const withSecrets = parseMcpPasteWithSecretValues(input);
        assertValidParsedResult(withSecrets.parsed, input);
        expect(typeof withSecrets.secretValues, input).toBe('object');
        parsedCount += 1;
      } catch (err) {
        if (!(err instanceof PasteParseError)) {
          throw new Error(
            `unexpected ${err instanceof Error ? err.name : typeof err} for input #${i} (${JSON.stringify(input)}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        rejectedCount += 1;
      }
    }

    expect(parsedCount + rejectedCount).toBe(total);
    expect(parsedCount).toBeGreaterThan(0);
    expect(rejectedCount).toBeGreaterThan(0);
  });
});
