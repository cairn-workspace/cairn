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

  it('supports multi-file skill files/updatedAt and MCP originalName/oauthProxied while keeping backwards compatibility', () => {
    const discoveredWithFiles = shared.machineDiscoveredSkillSchema.parse({
      slug: 'multi-skill',
      name: 'Multi Skill',
      harness: 'claude',
      path: '~/.claude/skills/multi-skill/SKILL.md',
      content: '# Multi Skill',
      files: [
        { path: 'SKILL.md', content: '# Multi Skill' },
        { path: 'scripts/ping.sh', content: '#!/bin/sh\necho pong\n' },
      ],
      updatedAt: 1_700_000_000_000,
    });
    expect(discoveredWithFiles.files).toHaveLength(2);
    expect(discoveredWithFiles.updatedAt).toBe(1_700_000_000_000);

    const legacyDiscovered = shared.machineDiscoveredSkillSchema.parse({
      slug: 'legacy-skill',
      name: 'Legacy Skill',
      harness: 'claude',
      path: '~/.claude/skills/legacy-skill/SKILL.md',
      content: '# Legacy',
    });
    expect(legacyDiscovered.files).toBeUndefined();
    expect(legacyDiscovered.updatedAt).toBeUndefined();

    const desiredResponse = shared.machineSyncResponseSchema.parse({
      syncRevision: 'rev-1',
      skills: [
        {
          id: 'multi-skill',
          slug: 'multi-skill',
          name: 'Multi Skill',
          content: '# Multi Skill',
          enabled: true,
          files: [{ path: 'scripts/ping.sh', content: 'echo ok' }],
          updatedAt: 1_700_000_001_000,
        },
      ],
      mcpServers: [
        {
          id: 'mcp-1',
          slug: 'iphone-use',
          label: 'iphone_use',
          transport: 'stdio',
          command: 'npx',
          args: ['iphone-mcp'],
          scope: 'global',
          enabled: true,
          originalName: 'iphone_use',
          oauthProxied: false,
        },
        {
          id: 'mcp-2',
          slug: 'linear',
          label: 'Linear',
          transport: 'http',
          url: 'https://mcp.linear.app/mcp',
          scope: 'global',
          enabled: true,
          originalName: 'Linear',
          oauthProxied: true,
        },
      ],
    });
    expect(desiredResponse.skills[0]?.files).toHaveLength(1);
    expect(desiredResponse.skills[0]?.updatedAt).toBe(1_700_000_001_000);
    expect(desiredResponse.mcpServers[0]?.originalName).toBe('iphone_use');
    expect(desiredResponse.mcpServers[1]?.oauthProxied).toBe(true);
  });
});
