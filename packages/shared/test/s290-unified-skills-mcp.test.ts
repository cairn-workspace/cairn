import { describe, expect, it } from 'vitest';
import * as shared from '../src/index.js';

describe('s290 unified skills & mcp shared contracts', () => {
  it('supports 2-tier global/project scope, stdio, enabled, origin, machineIds, and drops os in mcpConnectorRecordSchema', () => {
    const shape = shared.mcpConnectorRecordSchema.shape as Record<string, unknown>;
    expect(shape.os).toBeUndefined();
    expect(shape.scope).toBeDefined();
    expect(shape.enabled).toBeDefined();
    expect(shape.machineIds).toBeDefined();
    expect(shape.origin).toBeDefined();
    expect(shape.machineAvailability).toBeDefined();

    const parsed = shared.createMcpConnectorBodySchema.parse({
      kind: 'stdio',
      slug: 'local-fs',
      label: 'Local FS',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
      env: { API_TOKEN: 'secret-value' },
      scope: 'global',
      enabled: true,
    });
    expect(parsed.kind).toBe('stdio');
    expect(parsed.scope).toBe('global');
    expect(parsed.enabled).toBe(true);
  });

  it('exports machineSyncPayloadSchema with bidirectional discovery and availability', () => {
    const parsed = shared.machineSyncPayloadSchema.parse({
      machineId: 'm-1',
      discoveredSkills: [
        {
          slug: 'my-local-skill',
          name: 'My Local Skill',
          description: 'Discovered locally',
          harness: 'claude',
          path: '~/.claude/skills/my-local-skill/SKILL.md',
          content: '# My Local Skill',
        },
      ],
      discoveredMcpServers: [
        {
          name: 'local-git',
          transport: 'stdio',
          command: 'uvx',
          args: ['mcp-server-git'],
          harness: 'claude',
          scope: 'global',
          configPath: '~/.claude.json',
        },
      ],
      availability: [
        {
          connectorId: 'conn-1',
          available: false,
          reason: 'command_not_found',
        },
      ],
    });
    expect(parsed.discoveredSkills?.length).toBe(1);
    expect(parsed.discoveredMcpServers?.length).toBe(1);
    expect(parsed.availability?.[0]?.reason).toBe('command_not_found');
  });
});
