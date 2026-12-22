import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as mcpServers from '../src/services/integrations/mcp-servers.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const INTEGRATIONS_DIR = path.resolve(TEST_DIR, '../src/services/integrations');

const EXPECTED_MODULES = [
  'mcp-servers-store.ts',
  'mcp-servers-crud.ts',
  'mcp-servers-probe.ts',
  'mcp-servers-oauth.ts',
  'mcp-servers-runtime.ts',
] as const;

describe('mcp-servers responsibility split (#6212)', () => {
  it('keeps mcp-servers.ts facade <= 200 lines and each extracted domain module <= 700 lines', () => {
    const facadeLines = readFileSync(path.join(INTEGRATIONS_DIR, 'mcp-servers.ts'), 'utf8').split(
      '\n',
    ).length;
    expect(facadeLines).toBeLessThanOrEqual(200);

    for (const file of EXPECTED_MODULES) {
      const lines = readFileSync(path.join(INTEGRATIONS_DIR, file), 'utf8').split('\n').length;
      expect(lines, `${file} exceeds 700 lines`).toBeLessThanOrEqual(700);
    }
  });

  it('preserves all production public runtime exports from mcp-servers.ts', () => {
    const expected = [
      'CONNECTOR_TOOL_HYDRATE_BOUND_MS',
      'McpOAuthError',
      'brokerConnectorFetch',
      'checkMcpConnector',
      'completeMcpConnectorOAuth',
      'connectorEndpointBySlug',
      'connectorRow',
      'connectorSlugs',
      'createMcpConnector',
      'deleteMcpConnector',
      'githubAppOfDeps',
      'hydrateMissingConnectorTools',
      'listMcpConnectors',
      'mcpConnectorDepsOf',
      'newMcpOAuthState',
      'openConnectorHeaders',
      'parseAndProbeMcpPaste',
      'prepareMcpConnectorOAuth',
      'publicOAuthFetch',
      'refreshMcpConnectorToken',
      'stdioConnectorStatus',
      'stdioMcpServerSpecs',
      'toConnectorRecord',
      'updateMcpConnector',
    ] as const;
    for (const name of expected) {
      expect(name in mcpServers, `missing export ${name}`).toBe(true);
    }
  });
});
