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

  it('preserves JSONC config files, skips phantom directories for uninstalled harnesses, and discovers env/headers', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-s290-safe-'));
    const projectDir = mkdtempSync(join(tmpdir(), 'cairn-s290-safe-proj-'));

    const opencodeDir = join(homeDir, '.config', 'opencode');
    mkdirSync(opencodeDir, { recursive: true });
    const jsoncOriginal =
      '{\n  // user comment\n  "mcp": { "keep": { "type": "remote", "url": "https://keep.example" } },\n}\n';
    writeFileSync(join(opencodeDir, 'opencode.json'), jsoncOriginal, 'utf8');

    writeFileSync(
      join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'secret-stdio': {
            command: 'node',
            args: ['-v'],
            env: { MY_TOKEN: 'tok-stdio-1' },
          },
          'secret-http': {
            url: 'https://mcp.example.com',
            headers: { Authorization: 'Bearer tok-http-2' },
          },
        },
      }),
      'utf8',
    );

    const discovered = await mod.discoverLocalSkillsAndMcp({ homeDir, projectDir });
    const stdioMcp = discovered.mcpServers.find((m: { name: string }) => m.name === 'secret-stdio');
    const httpMcp = discovered.mcpServers.find((m: { name: string }) => m.name === 'secret-http');
    expect(stdioMcp?.env).toEqual({ MY_TOKEN: 'tok-stdio-1' });
    expect(httpMcp?.headers).toEqual({ Authorization: 'Bearer tok-http-2' });

    await mod.convergeSkillsAndMcp({
      homeDir,
      projectDir,
      machineId: 'machine-1',
      skills: [
        {
          id: 'sk-safe',
          slug: 'safe-skill',
          name: 'Safe Skill',
          content: '# Safe\n',
          enabled: true,
        },
      ],
      mcpServers: [
        {
          id: 'mcp-safe',
          slug: 'safe-http',
          label: 'Safe HTTP',
          transport: 'http',
          url: 'https://safe.example.com',
          scope: 'global',
          enabled: true,
        },
      ],
    });

    expect(readFileSync(join(opencodeDir, 'opencode.json'), 'utf8')).toBe(jsoncOriginal);
    expect(existsSync(join(homeDir, '.bottega'))).toBe(false);
    expect(existsSync(join(homeDir, '.factory'))).toBe(false);
    expect(existsSync(join(homeDir, '.qoder'))).toBe(false);
    const claudeAfter = JSON.parse(readFileSync(join(homeDir, '.claude.json'), 'utf8'));
    expect(claudeAfter.mcpServers['safe-http']).toBeDefined();
  });

  it('ignores malformed/non-string TOML inline tables, detects dotdir-only harnesses without phantom home files, and recursively removes stale skills', async () => {
    const mod = await import('../src/skills-mcp-sync.js');

    const tomlHome = mkdtempSync(join(tmpdir(), 'cairn-s175-toml-'));
    const codexDir = join(tomlHome, '.codex');
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, 'config.toml'),
      [
        '[mcp_servers.unclosed_inline]',
        'command = "node"',
        'env = { UNCLOSED = "yes"',
        '',
        '[mcp_servers.typed_inline]',
        'command = "node"',
        'env = { API_KEY = "ok", PORT = 3000 }',
        '',
      ].join('\n'),
      'utf8',
    );
    const discovered = await mod.discoverLocalSkillsAndMcp({ homeDir: tomlHome });
    const unclosed = discovered.mcpServers.find(
      (m: { name: string }) => m.name === 'unclosed_inline',
    );
    const typed = discovered.mcpServers.find((m: { name: string }) => m.name === 'typed_inline');
    expect(unclosed?.env).toBeUndefined();
    expect(typed?.env).toEqual({ API_KEY: 'ok' });

    const emptyHome = mkdtempSync(join(tmpdir(), 'cairn-s175-empty-'));
    await mod.convergeSkillsAndMcp({
      homeDir: emptyHome,
      machineId: 'machine-1',
      harnesses: ['claude'],
      skills: [
        {
          id: 'sk-1',
          slug: 'stale-demo',
          name: 'Stale Demo',
          content: '# Demo\n',
          enabled: true,
        },
      ],
      mcpServers: [
        {
          id: 'mcp-1',
          slug: 'demo-http',
          label: 'Demo HTTP',
          transport: 'http',
          url: 'https://demo.example.com',
          scope: 'global',
          enabled: true,
        },
      ],
    });
    expect(existsSync(join(emptyHome, '.claude'))).toBe(false);
    expect(existsSync(join(emptyHome, '.claude.json'))).toBe(false);

    const claudeParentHome = mkdtempSync(join(tmpdir(), 'cairn-s175-parent-'));
    mkdirSync(join(claudeParentHome, '.claude'), { recursive: true });
    await mod.convergeSkillsAndMcp({
      homeDir: claudeParentHome,
      machineId: 'machine-1',
      harnesses: ['claude'],
      skills: [
        {
          id: 'sk-1',
          slug: 'stale-demo',
          name: 'Stale Demo',
          content: '# Demo\n',
          enabled: true,
        },
      ],
      mcpServers: [],
    });
    const syncedSkillDir = join(claudeParentHome, '.claude', 'skills', 'stale-demo');
    expect(existsSync(join(syncedSkillDir, 'SKILL.md'))).toBe(true);

    await mod.convergeSkillsAndMcp({
      homeDir: claudeParentHome,
      machineId: 'machine-1',
      harnesses: ['claude'],
      skills: [],
      mcpServers: [],
    });
    expect(existsSync(syncedSkillDir)).toBe(false);
  });
});
