import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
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

  it('discovers without projectDir, deduplicates skills/MCP across harnesses and manifest, and parses TOML/opencode HTTP entries', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-s175-disc-'));
    mkdirSync(join(homeDir, '.claude', 'skills', 'dup-sk'), { recursive: true });
    mkdirSync(join(homeDir, '.codex', 'skills', 'dup-sk'), { recursive: true });
    mkdirSync(join(homeDir, '.config', 'opencode'), { recursive: true });

    await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'm-1',
      harnesses: ['claude', 'codex', 'opencode'],
      skills: [
        {
          id: 'sk-managed',
          slug: 'managed-sk',
          name: 'Managed Skill',
          content: '# Managed\n',
          enabled: true,
        },
      ],
      mcpServers: [
        {
          id: 'mcp-managed',
          slug: 'managed-mcp',
          label: 'Managed MCP',
          transport: 'http',
          url: 'https://managed.example.com',
          scope: 'global',
          enabled: true,
        },
      ],
    });

    writeFileSync(
      join(homeDir, '.claude', 'skills', 'dup-sk', 'SKILL.md'),
      '---\nname: Dup Skill\n---\nBody\n',
      'utf8',
    );
    writeFileSync(
      join(homeDir, '.codex', 'skills', 'dup-sk', 'SKILL.md'),
      '---\nname: Dup Skill Codex\n---\nBody\n',
      'utf8',
    );

    const claudeJson = JSON.parse(readFileSync(join(homeDir, '.claude.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    claudeJson.mcpServers['dup-mcp'] = { url: 'https://dup.example.com' };
    writeFileSync(join(homeDir, '.claude.json'), JSON.stringify(claudeJson, null, 2), 'utf8');

    const prevToml = readFileSync(join(homeDir, '.codex', 'config.toml'), 'utf8');
    writeFileSync(
      join(homeDir, '.codex', 'config.toml'),
      prevToml +
        '\n[mcp_servers."dup-mcp"]\nurl = "https://dup-codex.example.com"\n\n[mcp_servers."toml-http"]\nurl = "https://toml.example.com/mcp"\n',
      'utf8',
    );

    const ocJson = JSON.parse(
      readFileSync(join(homeDir, '.config', 'opencode', 'opencode.json'), 'utf8'),
    ) as { mcp: Record<string, unknown> };
    ocJson.mcp['dup-mcp'] = { url: 'https://dup-oc.example.com' };
    ocJson.mcp['oc-stdio'] = { command: ['node', '-v'] };
    ocJson.mcp['oc-http'] = { url: 'https://oc.example.com/mcp' };
    ocJson.mcp['oc-empty'] = {};
    writeFileSync(
      join(homeDir, '.config', 'opencode', 'opencode.json'),
      JSON.stringify(ocJson, null, 2),
      'utf8',
    );

    const discovered = await mod.discoverLocalSkillsAndMcp({
      homeDir,
      harnesses: ['claude', 'codex', 'opencode'],
    });

    expect(discovered.skills.map((sk) => sk.slug)).toEqual(['dup-sk']);
    expect(discovered.mcpServers.map((m) => m.name)).toEqual([
      'dup-mcp',
      'toml-http',
      'oc-stdio',
      'oc-http',
    ]);
    expect(discovered.mcpServers.find((m) => m.name === 'toml-http')).toMatchObject({
      transport: 'http',
      url: 'https://toml.example.com/mcp',
    });
    expect(discovered.mcpServers.find((m) => m.name === 'oc-stdio')).toMatchObject({
      transport: 'stdio',
      command: 'node',
      args: ['-v'],
    });
    expect(discovered.mcpServers.find((m) => m.name === 'oc-http')).toMatchObject({
      transport: 'http',
      url: 'https://oc.example.com/mcp',
    });
  });

  it('filters enabled and machineIds (including empty array) during convergence and reports HTTP MCP availability', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-s175-filter-'));
    mkdirSync(join(homeDir, '.claude'), { recursive: true });

    const result = await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'machine-a',
      harnesses: ['claude'],
      skills: [
        {
          id: 'sk-all',
          slug: 'sk-empty-machines',
          name: 'All Machines',
          content: '# All\n',
          enabled: true,
          machineIds: [],
        },
        {
          id: 'sk-off',
          slug: 'sk-disabled',
          name: 'Disabled',
          content: '# Off\n',
          enabled: false,
          machineIds: null,
        },
        {
          id: 'sk-other',
          slug: 'sk-other-machine',
          name: 'Other Machine',
          content: '# Other\n',
          enabled: true,
          machineIds: ['machine-b'],
        },
      ],
      mcpServers: [
        {
          id: 'mcp-http-ok',
          slug: 'http-ok',
          label: 'HTTP OK',
          transport: 'http',
          url: 'https://ok.example.com',
          scope: 'global',
          enabled: true,
          machineIds: [],
        },
        {
          id: 'mcp-disabled',
          slug: 'http-off',
          label: 'HTTP Off',
          transport: 'http',
          url: 'https://off.example.com',
          scope: 'global',
          enabled: false,
          machineIds: null,
        },
        {
          id: 'mcp-other',
          slug: 'http-other',
          label: 'HTTP Other',
          transport: 'http',
          url: 'https://other.example.com',
          scope: 'global',
          enabled: true,
          machineIds: ['machine-b'],
        },
      ],
    });

    expect(result.syncedSkillsCount).toBe(1);
    expect(result.syncedMcpCount).toBe(1);
    expect(result.availability).toEqual([
      { connectorId: 'mcp-http-ok', available: true, reason: null },
    ]);
    expect(existsSync(join(homeDir, '.claude', 'skills', 'sk-empty-machines', 'SKILL.md'))).toBe(
      true,
    );
    expect(existsSync(join(homeDir, '.claude', 'skills', 'sk-disabled'))).toBe(false);
    expect(existsSync(join(homeDir, '.claude', 'skills', 'sk-other-machine'))).toBe(false);
  });

  it('heals dangling skill symlinks, isolates path conflicts, removes stale symlinks, skips unchanged writes, and tolerates unreadable local discovery', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-sync-resilience-'));
    const skillsRoot = join(homeDir, '.claude', 'skills');
    const codexSkillsRoot = join(homeDir, '.codex', 'skills');
    mkdirSync(skillsRoot, { recursive: true });
    mkdirSync(codexSkillsRoot, { recursive: true });

    const danglingActive = join(skillsRoot, 'broken-active');
    symlinkSync(join(homeDir, 'missing-target-dir'), danglingActive);

    const staleBroken = join(skillsRoot, 'stale-dangling');
    symlinkSync(join(homeDir, 'missing-stale-target'), staleBroken);
    mkdirSync(join(homeDir, '.cairn'), { recursive: true });
    writeFileSync(
      join(homeDir, '.cairn', 'cairn-sync-manifest.json'),
      JSON.stringify({ skillSlugs: ['stale-dangling'], mcpNames: [] }),
      'utf8',
    );

    const fileConflict = join(skillsRoot, 'file-conflict');
    writeFileSync(fileConflict, 'user regular file', 'utf8');

    const realSkillSrc = join(homeDir, 'external-skill-src');
    mkdirSync(join(realSkillSrc, 'scripts'), { recursive: true });
    writeFileSync(join(realSkillSrc, 'scripts', 'helper.sh'), '#!/bin/sh\necho hi\n', 'utf8');
    symlinkSync(realSkillSrc, join(skillsRoot, 'linked-skill'));

    const res1 = await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'machine-1',
      harnesses: ['claude', 'codex'],
      skills: [
        {
          id: 'sk-broken',
          slug: 'broken-active',
          name: 'Broken Active',
          content: '# Recovered Skill\n',
          enabled: true,
        },
        {
          id: 'sk-conflict',
          slug: 'file-conflict',
          name: 'File Conflict',
          content: '# Conflict\n',
          enabled: true,
        },
        {
          id: 'sk-linked',
          slug: 'linked-skill',
          name: 'Linked Skill',
          content: '# Linked Content\n',
          enabled: true,
        },
      ],
      mcpServers: [
        {
          id: 'mcp-1',
          slug: 'synced-http',
          label: 'Synced HTTP',
          transport: 'http',
          url: 'https://synced.example.com/mcp',
          scope: 'global',
          enabled: true,
        },
      ],
    });

    expect(lstatSync(danglingActive).isDirectory()).toBe(true);
    expect(readFileSync(join(danglingActive, 'SKILL.md'), 'utf8')).toBe('# Recovered Skill\n');

    expect(() => lstatSync(staleBroken)).toThrow();

    expect(readFileSync(fileConflict, 'utf8')).toBe('user regular file');
    expect(existsSync(join(codexSkillsRoot, 'file-conflict', 'SKILL.md'))).toBe(true);
    const claudeJson = JSON.parse(readFileSync(join(homeDir, '.claude.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(claudeJson.mcpServers['synced-http']).toBeDefined();
    expect(res1.warnings).toHaveLength(1);
    expect(res1.warnings[0]).toContain('file-conflict');

    expect(lstatSync(join(skillsRoot, 'linked-skill')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(realSkillSrc, 'scripts', 'helper.sh'))).toBe(true);
    expect(readFileSync(join(realSkillSrc, 'SKILL.md'), 'utf8')).toBe('# Linked Content\n');

    const fixedPast = new Date('2024-01-01T00:00:00.000Z');
    const stableFiles = [
      join(danglingActive, 'SKILL.md'),
      join(homeDir, '.claude.json'),
      join(homeDir, '.cairn', 'cairn-sync-manifest.json'),
    ];
    for (const f of stableFiles) utimesSync(f, fixedPast, fixedPast);

    await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'machine-1',
      harnesses: ['claude', 'codex'],
      skills: [
        {
          id: 'sk-broken',
          slug: 'broken-active',
          name: 'Broken Active',
          content: '# Recovered Skill\n',
          enabled: true,
        },
        {
          id: 'sk-conflict',
          slug: 'file-conflict',
          name: 'File Conflict',
          content: '# Conflict\n',
          enabled: true,
        },
        {
          id: 'sk-linked',
          slug: 'linked-skill',
          name: 'Linked Skill',
          content: '# Linked Content\n',
          enabled: true,
        },
      ],
      mcpServers: [
        {
          id: 'mcp-1',
          slug: 'synced-http',
          label: 'Synced HTTP',
          transport: 'http',
          url: 'https://synced.example.com/mcp',
          scope: 'global',
          enabled: true,
        },
      ],
    });

    for (const f of stableFiles) {
      expect(statSync(f).mtimeMs).toBe(fixedPast.getTime());
    }

    const badSkillDir = join(skillsRoot, 'bad-discover-entry');
    mkdirSync(join(badSkillDir, 'SKILL.md'), { recursive: true });
    symlinkSync(join(homeDir, 'nonexistent-for-discover'), join(skillsRoot, 'dangling-discover'));
    const goodSkillDir = join(skillsRoot, 'good-discover');
    mkdirSync(goodSkillDir, { recursive: true });
    writeFileSync(join(goodSkillDir, 'SKILL.md'), '---\nname: Good\n---\nHello\n', 'utf8');

    const discovered = await mod.discoverLocalSkillsAndMcp({
      homeDir,
      harnesses: ['claude'],
    });
    expect(discovered.skills.map((s) => s.slug)).toContain('good-discover');
  });

  it('preserves surrounding TOML sections and converges stdio and HTTP MCP entries for opencode', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-sync-toml-opencode-'));

    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    writeFileSync(
      join(homeDir, '.codex', 'config.toml'),
      [
        'model = "gpt-5"',
        '',
        '[mcp_servers.stale-one]',
        'command = "old-bin"',
        '',
        '[profiles.default]',
        'approval_policy = "never"',
        '',
      ].join('\n'),
      'utf8',
    );
    mkdirSync(join(homeDir, '.config', 'opencode'), { recursive: true });
    writeFileSync(join(homeDir, '.config', 'opencode', 'opencode.json'), '{}', 'utf8');
    mkdirSync(join(homeDir, '.cairn'), { recursive: true });
    writeFileSync(
      join(homeDir, '.cairn', 'cairn-sync-manifest.json'),
      JSON.stringify({ skillSlugs: [], mcpNames: ['stale-one'] }),
      'utf8',
    );

    const res = await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'machine-1',
      harnesses: ['codex', 'opencode'],
      skills: [],
      mcpServers: [
        {
          id: 'mcp-stdio',
          slug: 'local-tool',
          label: 'Local Tool',
          transport: 'stdio',
          command: process.execPath,
          args: ['-v'],
          env: { FOO: 'bar' },
          scope: 'global',
          enabled: true,
        },
        {
          id: 'mcp-http',
          slug: 'remote-tool',
          label: 'Remote Tool',
          transport: 'http',
          url: 'https://remote.example.com/mcp',
          headers: { Authorization: 'Bearer tok' },
          scope: 'global',
          enabled: true,
        },
      ],
    });

    expect(res.warnings).toEqual([]);

    const codexToml = readFileSync(join(homeDir, '.codex', 'config.toml'), 'utf8');
    expect(codexToml).toContain('model = "gpt-5"');
    expect(codexToml).not.toContain('[mcp_servers.stale-one]');
    expect(codexToml).toContain('[profiles.default]');
    expect(codexToml).toContain('approval_policy = "never"');
    expect(codexToml).toContain('[mcp_servers."local-tool"]');

    const opencodeJson = JSON.parse(
      readFileSync(join(homeDir, '.config', 'opencode', 'opencode.json'), 'utf8'),
    ) as {
      mcp: Record<
        string,
        {
          type: string;
          command?: string[];
          environment?: Record<string, string>;
          url?: string;
          headers?: Record<string, string>;
          enabled: boolean;
        }
      >;
    };
    expect(opencodeJson.mcp['local-tool']).toEqual({
      type: 'local',
      command: [process.execPath, '-v'],
      environment: { FOO: 'bar' },
      enabled: true,
    });
    expect(opencodeJson.mcp['remote-tool']).toEqual({
      type: 'remote',
      url: 'https://remote.example.com/mcp',
      headers: { Authorization: 'Bearer tok' },
      enabled: true,
    });
  });
});
