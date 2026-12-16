import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OAR_HARNESS_CATALOG } from '@cairn/shared';
import { describe, expect, it } from 'vitest';

describe('s290 daemon 24-harness discovery, convergence & preflight', () => {
  it('discovers local skills and MCP configs across all 24 harnesses and converges enabled items with manifest tracking', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    expect(typeof mod.discoverLocalSkillsAndMcp).toBe('function');
    expect(typeof mod.convergeSkillsAndMcp).toBe('function');

    const root = mkdtempSync(join(tmpdir(), 'cairn-s290-'));
    const homeDir = join(root, 'home');
    const projectDir = join(root, 'project');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const claudeSkillDir = join(homeDir, '.claude', 'skills', 'user-local-skill');
    mkdirSync(claudeSkillDir, { recursive: true });
    writeFileSync(
      join(claudeSkillDir, 'SKILL.md'),
      '---\nname: User Local Skill\ndescription: Pre-existing local skill\n---\nUse carefully.\n',
      'utf8',
    );
    writeFileSync(
      join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'user-local-mcp': {
            command: 'node',
            args: ['-e', 'console.log(1)'],
          },
        },
      }),
      'utf8',
    );

    const discovered = await mod.discoverLocalSkillsAndMcp({
      homeDir,
      projectDir,
      harnesses: Object.keys(OAR_HARNESS_CATALOG) as Array<keyof typeof OAR_HARNESS_CATALOG>,
    });

    expect(discovered.skills.some((s: { slug: string }) => s.slug === 'user-local-skill')).toBe(
      true,
    );
    expect(discovered.mcpServers.some((m: { name: string }) => m.name === 'user-local-mcp')).toBe(
      true,
    );

    const result = await mod.convergeSkillsAndMcp({
      homeDir,
      projectDir,
      machineId: 'machine-1',
      skills: [
        {
          id: 'sk-1',
          slug: 'cairn-global-skill',
          name: 'Cairn Global Skill',
          description: 'Synced everywhere',
          content: '# Cairn Global Skill\n',
          enabled: true,
        },
      ],
      mcpServers: [
        {
          id: 'mcp-ok',
          slug: 'cairn-node-mcp',
          label: 'cairn-node-mcp',
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 1000)'],
          env: { SECRET_KEY: 'top-secret' },
          scope: 'global',
          enabled: true,
        },
        {
          id: 'mcp-missing',
          slug: 'missing-bin-mcp',
          label: 'missing-bin-mcp',
          transport: 'stdio',
          command: 'cairn_definitely_nonexistent_binary_xyz_290',
          args: [],
          scope: 'global',
          enabled: true,
        },
      ],
    });

    const missingAvail = result.availability.find(
      (a: { connectorId: string }) => a.connectorId === 'mcp-missing',
    );
    expect(missingAvail).toBeDefined();
    expect(missingAvail?.available).toBe(false);
    expect(missingAvail?.reason).toBe('command_not_found');

    const claudeJson = JSON.parse(readFileSync(join(homeDir, '.claude.json'), 'utf8'));
    expect(claudeJson.mcpServers['user-local-mcp']).toBeDefined();
    expect(claudeJson.mcpServers['cairn-node-mcp']).toBeDefined();
    expect(claudeJson.mcpServers['missing-bin-mcp']).toBeUndefined();
    expect(existsSync(join(homeDir, '.claude', 'skills', 'cairn-global-skill', 'SKILL.md'))).toBe(
      true,
    );
  });

  it('parses skill frontmatter, Codex TOML MCP configs, and stdio availability edge cases', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-s290-mut-'));
    const projectDir = mkdtempSync(join(tmpdir(), 'cairn-s290-mut-proj-'));

    mkdirSync(join(homeDir, '.claude', 'skills', 'fm-skill'), { recursive: true });
    writeFileSync(
      join(homeDir, '.claude', 'skills', 'fm-skill', 'SKILL.md'),
      '---\nname: Frontmatter Skill\ndescription: Exact Description\nauthor: ignored\n---\n# Body\n',
    );

    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    writeFileSync(
      join(homeDir, '.codex', 'config.toml'),
      '# comment line\n\n[other_section]\nfoo = "bar"\n\n[mcp_servers.codex_local]\ncommand = "node"\nargs = ["-v"]\n',
    );

    const discovered = await mod.discoverLocalSkillsAndMcp({ homeDir, projectDir });
    const fmSkill = discovered.skills.find((s: { slug: string }) => s.slug === 'fm-skill');
    expect(fmSkill?.name).toBe('Frontmatter Skill');
    expect(fmSkill?.description).toBe('Exact Description');

    const tomlMcp = discovered.mcpServers.find((m: { name: string }) => m.name === 'codex_local');
    expect(tomlMcp).toBeDefined();
    expect(tomlMcp?.command).toBe('node');
    expect(tomlMcp?.args).toEqual(['-v']);

    await mod.convergeSkillsAndMcp({
      homeDir,
      projectDir,
      machineId: 'machine-1',
      skills: [],
      mcpServers: [
        {
          id: 'mcp-toml-stdio',
          slug: 'toml-stdio',
          label: 'toml-stdio',
          transport: 'stdio',
          command: process.execPath,
          args: ['--version'],
          env: { API_KEY: 'secret-123' },
          scope: 'global',
          enabled: true,
        },
        {
          id: 'mcp-toml-stdio-minimal',
          slug: 'toml-stdio-minimal',
          label: 'toml-stdio-minimal',
          transport: 'stdio',
          command: process.execPath,
          args: [],
          env: {},
          scope: 'global',
          enabled: true,
        },
        {
          id: 'mcp-toml-http',
          slug: 'toml-http',
          label: 'toml-http',
          transport: 'http',
          url: 'https://mcp.example.com/sse',
          scope: 'global',
          enabled: true,
        },
      ],
    });

    const codexToml = readFileSync(join(homeDir, '.codex', 'config.toml'), 'utf8');
    expect(codexToml).toContain('args = ["--version"]');
    expect(codexToml).toContain('env = { API_KEY = "secret-123" }');
    expect(codexToml).toContain('[mcp_servers."toml-stdio-minimal"]');
    expect(codexToml).not.toContain('args = []');
    expect(codexToml).not.toContain('env = {  }');
    expect(codexToml).toContain('url = "https://mcp.example.com/sse"');

    expect(mod.checkStdioCommandAvailable('').available).toBe(false);
    expect(mod.checkStdioCommandAvailable('   ').available).toBe(false);
    expect(mod.checkStdioCommandAvailable(homeDir).available).toBe(false);
    expect(mod.checkStdioCommandAvailable(join(homeDir, 'nonexistent-binary'))).toEqual({
      available: false,
      reason: 'command_not_found',
    });
    expect(mod.checkStdioCommandAvailable(process.execPath).available).toBe(true);
    expect(mod.checkStdioCommandAvailable('node')).toEqual({
      available: true,
      reason: null,
    });
  });
});
