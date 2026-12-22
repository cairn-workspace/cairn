import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import * as formatsMod from '../src/services/integrations/mcp-paste-formats.js';
import * as normalizeMod from '../src/services/integrations/mcp-paste-normalize.js';
import * as parser from '../src/services/integrations/mcp-paste-parser.js';
import * as shellMod from '../src/services/integrations/mcp-paste-shell.js';
import * as typesMod from '../src/services/integrations/mcp-paste-types.js';

const EXPECTED_SIBLINGS = [
  'mcp-paste-types.ts',
  'mcp-paste-shell.ts',
  'mcp-paste-normalize.ts',
  'mcp-paste-formats.ts',
];

describe('mcp-paste-parser.ts domain split', () => {
  test('splits mcp-paste-parser.ts into focused sibling modules under size bounds', () => {
    const entryPath = resolve(
      import.meta.dirname,
      '../src/services/integrations/mcp-paste-parser.ts',
    );
    const entryLines = readFileSync(entryPath, 'utf8').split('\n').length;
    expect(entryLines).toBeLessThanOrEqual(160);

    for (const name of EXPECTED_SIBLINGS) {
      const filePath = resolve(import.meta.dirname, `../src/services/integrations/${name}`);
      expect(existsSync(filePath)).toBe(true);
      const lines = readFileSync(filePath, 'utf8').split('\n').length;
      expect(lines).toBeGreaterThan(40);
      expect(lines).toBeLessThanOrEqual(450);
    }
  });

  test('preserves exact runtime references and parsing behavior across sibling modules', () => {
    expect(parser.MCP_PASTE_PROBE_TIMEOUT_MS).toBe(typesMod.MCP_PASTE_PROBE_TIMEOUT_MS);
    expect(typeof typesMod.PasteParseError).toBe('function');
    expect(parser.defaultKillProcessTree).toBe(typesMod.defaultKillProcessTree);
    expect(typeof shellMod.tokenizeShellCommand).toBe('function');
    expect(parser.assertSafeStdioCommand).toBe(shellMod.assertSafeStdioCommand);
    expect(typeof normalizeMod.buildHttpServer).toBe('function');
    expect(typeof formatsMod.parseJsonOrFragment).toBe('function');

    const parsed = parser.parseMcpPaste(
      JSON.stringify({
        mcpServers: {
          demo: { url: 'https://mcp.example.com/sse' },
        },
      }),
    );
    expect(parsed.primary.sourceFormat).toBe('json');
    expect(parsed.servers).toHaveLength(1);
    expect(parsed.servers[0]?.name).toBe('demo');
  });
});
