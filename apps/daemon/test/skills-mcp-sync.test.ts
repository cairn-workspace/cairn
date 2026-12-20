import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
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
    expect(codexToml).toContain('args = [ "--version" ]');
    expect(codexToml).toContain('[mcp_servers.toml-stdio.env]');
    expect(codexToml).toContain('API_KEY = "secret-123"');
    expect(codexToml).toContain('[mcp_servers.toml-stdio-minimal]');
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

    const opencodeAfter = readFileSync(join(opencodeDir, 'opencode.json'), 'utf8');
    expect(opencodeAfter).toContain('// user comment');
    expect(opencodeAfter).toContain('"keep"');
    expect(opencodeAfter).toContain('"safe-http"');
    expect(existsSync(join(homeDir, '.bottega'))).toBe(false);
    expect(existsSync(join(homeDir, '.factory'))).toBe(false);
    expect(existsSync(join(homeDir, '.qoder'))).toBe(false);
    const claudeAfter = JSON.parse(readFileSync(join(homeDir, '.claude.json'), 'utf8'));
    expect(claudeAfter.mcpServers['safe-http']).toBeDefined();
  });

  it('ignores malformed/non-string TOML inline tables, detects dotdir-only harnesses without phantom home files, and recursively removes stale skills', async () => {
    const mod = await import('../src/skills-mcp-sync.js');

    const malformedHome = mkdtempSync(join(tmpdir(), 'cairn-s175-toml-bad-'));
    mkdirSync(join(malformedHome, '.codex'), { recursive: true });
    writeFileSync(
      join(malformedHome, '.codex', 'config.toml'),
      '[mcp_servers.unclosed_inline]\ncommand = "node"\nenv = { UNCLOSED = "yes"\n',
      'utf8',
    );
    const malformedDiscovered = await mod.discoverLocalSkillsAndMcp({ homeDir: malformedHome });
    expect(malformedDiscovered.mcpServers).toEqual([]);

    const tomlHome = mkdtempSync(join(tmpdir(), 'cairn-s175-toml-'));
    const codexDir = join(tomlHome, '.codex');
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, 'config.toml'),
      [
        '[mcp_servers.typed_inline]',
        'command = "node"',
        'env = { API_KEY = "ok", PORT = 3000 }',
        '',
      ].join('\n'),
      'utf8',
    );
    const discovered = await mod.discoverLocalSkillsAndMcp({ homeDir: tomlHome });
    const typed = discovered.mcpServers.find((m: { name: string }) => m.name === 'typed_inline');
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

    expect(lstatSync(danglingActive).isSymbolicLink()).toBe(true);
    expect(statSync(danglingActive).isDirectory()).toBe(true);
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
    expect(readFileSync(join(skillsRoot, 'linked-skill', 'SKILL.md'), 'utf8')).toBe(
      '# Linked Content\n',
    );

    const fixedPast = new Date('2024-01-01T00:00:00.000Z');
    const stableFiles = [
      join(homeDir, '.agents', 'skills', 'broken-active', 'SKILL.md'),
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
    expect(codexToml).toContain('[mcp_servers.local-tool]');

    const opencodeJson = JSON.parse(
      readFileSync(join(homeDir, '.config', 'opencode', 'opencode.json'), 'utf8'),
    ) as {
      mcp: {
        servers?: Record<
          string,
          {
            type: string;
            command?: string[];
            environment?: Record<string, string>;
            url?: string;
            headers?: Record<string, string>;
          }
        >;
      };
    };
    expect(opencodeJson.mcp.servers?.['local-tool']).toEqual({
      type: 'local',
      command: [process.execPath, '-v'],
      environment: { FOO: 'bar' },
    });
    expect(opencodeJson.mcp.servers?.['remote-tool']).toEqual({
      type: 'remote',
      url: 'https://remote.example.com/mcp',
      headers: { Authorization: 'Bearer tok' },
    });
  });
});

describe('sync-v2 daemon engine: stdlib parsers, canonical symlinks, harness MCP formats & oauth proxy', () => {
  it('parses and updates opencode.jsonc losslessly with jsonc-parser while preserving comments and other keys', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-syncv2-jsonc-'));
    const opencodeDir = join(homeDir, '.config', 'opencode');
    mkdirSync(opencodeDir, { recursive: true });
    const originalJsonc = [
      '{',
      '  // keep this header comment',
      '  "$schema": "https://opencode.ai/config.json",',
      '  "mcp": {',
      '    "servers": {',
      '      // user local mcp',
      '      "local-keep": {',
      '        "type": "remote",',
      '        "url": "https://keep.example.com/mcp",',
      '      },',
      '      "disabled-oc": {',
      '        "type": "local",',
      '        "command": ["node", "-v"],',
      '        "disabled": true,',
      '      },',
      '    },',
      '    // legacy top-level duplicate to prune',
      '    "remote-synced": {',
      '      "type": "remote",',
      '      "url": "https://old-top-level.example.com/mcp",',
      '      "enabled": true,',
      '    },',
      '  },',
      '}',
      '',
    ].join('\n');
    const jsoncPath = join(opencodeDir, 'opencode.jsonc');
    writeFileSync(jsoncPath, originalJsonc, 'utf8');
    const legacyJsonPath = join(opencodeDir, 'opencode.json');
    writeFileSync(
      legacyJsonPath,
      JSON.stringify(
        {
          mcp: {
            'remote-synced': {
              type: 'remote',
              url: 'https://stale.example.com/mcp',
              enabled: true,
            },
            'user-unmanaged': { type: 'local', command: ['echo', 'hi'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    mkdirSync(join(homeDir, '.cairn'), { recursive: true });
    writeFileSync(
      join(homeDir, '.cairn', 'cairn-sync-manifest.json'),
      JSON.stringify({ skillSlugs: [], mcpNames: ['remote-synced'] }),
      'utf8',
    );

    const discovered = await mod.discoverLocalSkillsAndMcp({
      homeDir,
      harnesses: ['opencode'],
    });
    expect(discovered.mcpServers.map((m) => m.name)).toEqual(['local-keep', 'user-unmanaged']);

    await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'machine-1',
      harnesses: ['opencode'],
      skills: [],
      mcpServers: [
        {
          id: 'mcp-oc-new',
          slug: 'remote-synced',
          label: 'Remote Synced',
          transport: 'http',
          url: 'https://synced.example.com/mcp',
          headers: { 'X-Custom': 'v2' },
          scope: 'global',
          enabled: true,
        },
      ],
    });

    const updatedJsonc = readFileSync(jsoncPath, 'utf8');
    expect(updatedJsonc).toContain('// keep this header comment');
    expect(updatedJsonc).toContain('// user local mcp');
    expect(updatedJsonc).toContain('"$schema": "https://opencode.ai/config.json"');
    expect(updatedJsonc).toContain('"local-keep"');
    const parsedJsonc = (await import('jsonc-parser/lib/esm/main.js')).parse(updatedJsonc) as {
      mcp: { servers?: Record<string, unknown>; 'remote-synced'?: unknown };
    };
    expect(parsedJsonc.mcp['remote-synced']).toBeUndefined();
    expect(parsedJsonc.mcp.servers?.['remote-synced']).toEqual({
      type: 'remote',
      url: 'https://synced.example.com/mcp',
      headers: { 'X-Custom': 'v2' },
    });
    const updatedLegacy = JSON.parse(readFileSync(legacyJsonPath, 'utf8')) as {
      mcp: Record<string, unknown>;
    };
    expect(updatedLegacy.mcp['remote-synced']).toBeUndefined();
    expect(updatedLegacy.mcp['user-unmanaged']).toEqual({
      type: 'local',
      command: ['echo', 'hi'],
    });
  });

  it('uses smol-toml for Codex: skips disabled entries, uses originalName, writes http_headers & env subtables, and cleans stale subtables', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-syncv2-toml-'));
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    const tomlPath = join(homeDir, '.codex', 'config.toml');
    writeFileSync(
      tomlPath,
      [
        '# top comment',
        'model = "gpt-5"',
        '',
        '[mcp_servers.disabled_server]',
        'command = "node"',
        'enabled = false',
        '',
        '[mcp_servers.iphone_use]',
        'command = "uvx"',
        'args = ["iphone-mcp"]',
        '',
        '[mcp_servers.iphone_use.env]',
        'DEVICE_ID = "abc"',
        '',
        '[mcp_servers.stale_subtable]',
        'url = "https://stale.example.com"',
        '',
        '[mcp_servers.stale_subtable.http_headers]',
        'Authorization = "Bearer stale"',
        '',
        '[profiles.default]',
        'approval_policy = "never"',
        '',
      ].join('\n'),
      'utf8',
    );
    mkdirSync(join(homeDir, '.cairn'), { recursive: true });
    writeFileSync(
      join(homeDir, '.cairn', 'cairn-sync-manifest.json'),
      JSON.stringify({ skillSlugs: [], mcpNames: ['stale_subtable'] }),
      'utf8',
    );

    const discovered = await mod.discoverLocalSkillsAndMcp({
      homeDir,
      harnesses: ['codex'],
    });
    expect(discovered.mcpServers.map((m) => m.name)).toEqual(['iphone_use']);
    expect(discovered.mcpServers[0]?.env).toEqual({ DEVICE_ID: 'abc' });

    await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'machine-1',
      harnesses: ['codex'],
      skills: [],
      mcpServers: [
        {
          id: 'mcp-iphone',
          slug: 'iphone-use',
          originalName: 'iphone_use',
          label: 'iphone_use',
          transport: 'stdio',
          command: process.execPath,
          args: ['-v'],
          env: { DEVICE_ID: 'xyz' },
          scope: 'global',
          enabled: true,
        } as never,
        {
          id: 'mcp-http',
          slug: 'cloud-mcp',
          label: 'cloud-mcp',
          transport: 'http',
          url: 'https://cloud.example.com/mcp',
          headers: { Authorization: 'Bearer tok' },
          scope: 'global',
          enabled: true,
        },
      ],
    });

    const after = readFileSync(tomlPath, 'utf8');
    expect(after).toContain('# top comment');
    expect(after).toContain('[profiles.default]');
    expect(after).not.toContain('stale_subtable');
    expect(after).not.toContain('Bearer stale');
    expect(after).toContain('[mcp_servers.iphone_use]');
    expect(after).not.toContain('[mcp_servers.iphone-use]');
    expect(after).toContain('[mcp_servers.iphone_use.env]');
    expect(after).toContain('DEVICE_ID = "xyz"');
    expect(after).toContain('[mcp_servers.cloud-mcp.http_headers]');
    expect(after).toContain('Authorization = "Bearer tok"');
    expect(after).toContain('enabled = true');
  });

  it('converges multi-file skills to canonical ~/.agents/skills, projects symlinks to harnesses + ~/.gemini/skills, handles EPERM fallback & safe stale cleanup', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-syncv2-canon-'));
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    mkdirSync(join(homeDir, '.gemini'), { recursive: true });
    mkdirSync(join(homeDir, '.agents', 'skills', 'multi-skill', 'scripts'), { recursive: true });
    writeFileSync(
      join(homeDir, '.agents', 'skills', 'multi-skill', 'scripts', 'obsolete.sh'),
      'echo old\n',
      'utf8',
    );
    mkdirSync(join(homeDir, '.claude', 'skills', 'multi-skill'), { recursive: true });
    writeFileSync(
      join(homeDir, '.claude', 'skills', 'multi-skill', 'SKILL.md'),
      '# old copy\n',
      'utf8',
    );
    mkdirSync(join(homeDir, '.cairn'), { recursive: true });
    writeFileSync(
      join(homeDir, '.cairn', 'cairn-sync-manifest.json'),
      JSON.stringify({ skillSlugs: ['multi-skill', 'stale-ext'], mcpNames: [] }),
      'utf8',
    );

    const extTarget = join(homeDir, 'external-untouched-skill');
    mkdirSync(extTarget, { recursive: true });
    writeFileSync(join(extTarget, 'SKILL.md'), '# external\n', 'utf8');
    symlinkSync(extTarget, join(homeDir, '.claude', 'skills', 'stale-ext'));

    const res = await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'machine-1',
      harnesses: ['claude', 'antigravity'],
      skills: [
        {
          id: 'sk-multi',
          slug: 'multi-skill',
          name: 'Multi Skill',
          content: '---\nname: Multi Skill\n---\n# Main\n',
          files: [
            { path: 'SKILL.md', content: '---\nname: Multi Skill\n---\n# Main\n' },
            { path: 'scripts/run.sh', content: '#!/bin/sh\necho ok\n' },
            { path: '../escape.txt', content: 'bad' },
          ],
          enabled: true,
        } as never,
      ],
      mcpServers: [],
    });

    const canonicalDir = join(homeDir, '.agents', 'skills', 'multi-skill');
    expect(existsSync(join(canonicalDir, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(canonicalDir, 'scripts', 'run.sh'))).toBe(true);
    expect(existsSync(join(canonicalDir, 'scripts', 'obsolete.sh'))).toBe(false);
    expect(existsSync(join(homeDir, '.agents', 'skills', 'escape.txt'))).toBe(false);
    expect(res.warnings.some((w) => w.includes('escape.txt'))).toBe(true);

    const claudeLink = join(homeDir, '.claude', 'skills', 'multi-skill');
    const geminiLink = join(homeDir, '.gemini', 'skills', 'multi-skill');
    const agyLink = join(homeDir, '.gemini', 'antigravity', 'skills', 'multi-skill');
    expect(lstatSync(claudeLink).isSymbolicLink()).toBe(true);
    expect(res.warnings.join('\n')).toContain('本机副本已并入 Cairn');
    expect(lstatSync(geminiLink).isSymbolicLink()).toBe(true);
    expect(lstatSync(agyLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(geminiLink, 'scripts', 'run.sh'), 'utf8')).toContain('echo ok');

    expect(() => lstatSync(join(homeDir, '.claude', 'skills', 'stale-ext'))).toThrow();
    expect(existsSync(join(extTarget, 'SKILL.md'))).toBe(true);

    const sharedDir = join(homeDir, '.agents', 'skills', 'user-shared');
    mkdirSync(join(sharedDir, '.git'), { recursive: true });
    mkdirSync(join(sharedDir, 'references'), { recursive: true });
    writeFileSync(join(sharedDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    writeFileSync(join(sharedDir, 'SKILL.md'), '---\nname: Shared\n---\nBody\n', 'utf8');
    writeFileSync(join(sharedDir, 'references', 'doc.md'), '# Ref\n', 'utf8');
    writeFileSync(join(sharedDir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02]));

    const geminiOnly = join(homeDir, '.gemini', 'skills', 'gemini-only');
    mkdirSync(geminiOnly, { recursive: true });
    writeFileSync(join(geminiOnly, 'SKILL.md'), '---\nname: Gemini Only\n---\nHi\n', 'utf8');

    const discovered = await mod.discoverLocalSkillsAndMcp({
      homeDir,
      harnesses: ['claude', 'antigravity'],
    });
    const sharedFound = discovered.skills.find((s) => s.slug === 'user-shared') as
      | ((typeof discovered.skills)[number] & {
          files?: Array<{ path: string; content: string }>;
          updatedAt?: number;
        })
      | undefined;
    expect(sharedFound?.harness).toBe('shared');
    expect(sharedFound?.files?.map((f) => f.path).sort()).toEqual([
      'SKILL.md',
      'references/doc.md',
    ]);
    expect(typeof sharedFound?.updatedAt).toBe('number');
    expect(discovered.skills.find((s) => s.slug === 'gemini-only')?.harness).toBe('antigravity');
  });

  it('writes type: "http" for Claude HTTP MCP and stdio mcp-proxy command for oauthProxied MCPs without writing tokens to disk', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-syncv2-oauth-'));
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    mkdirSync(join(homeDir, '.config', 'opencode'), { recursive: true });

    const res = await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'machine-1',
      harnesses: ['claude', 'codex', 'opencode'],
      cliEntryPath: '/opt/cairn/dist/cli.mjs',
      skills: [],
      mcpServers: [
        {
          id: 'mcp-http-plain',
          slug: 'plain-http',
          label: 'Plain HTTP',
          transport: 'http',
          url: 'https://plain.example.com/mcp',
          headers: { 'X-Api-Key': 'key-1' },
          scope: 'global',
          enabled: true,
        },
        {
          id: 'mcp-oauth',
          slug: 'linear-oauth',
          label: 'Linear OAuth',
          transport: 'http',
          url: 'https://mcp.linear.app/mcp',
          headers: { Authorization: 'Bearer SHOULD_NOT_BE_ON_DISK' },
          oauthProxied: true,
          scope: 'global',
          enabled: true,
        } as never,
      ],
    } as never);

    expect(res.availability).toEqual([
      { connectorId: 'mcp-http-plain', available: true, reason: null },
      { connectorId: 'mcp-oauth', available: true, reason: null },
    ]);

    const claudeJson = JSON.parse(readFileSync(join(homeDir, '.claude.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(claudeJson.mcpServers['plain-http']).toEqual({
      type: 'http',
      url: 'https://plain.example.com/mcp',
      headers: { 'X-Api-Key': 'key-1' },
    });
    expect(claudeJson.mcpServers['linear-oauth']).toEqual({
      command: process.execPath,
      args: ['/opt/cairn/dist/cli.mjs', 'mcp-proxy', 'linear-oauth'],
    });
    expect(readFileSync(join(homeDir, '.claude.json'), 'utf8')).not.toContain(
      'SHOULD_NOT_BE_ON_DISK',
    );

    const codexToml = readFileSync(join(homeDir, '.codex', 'config.toml'), 'utf8');
    expect(codexToml).not.toContain('SHOULD_NOT_BE_ON_DISK');
    expect(codexToml).toContain('/opt/cairn/dist/cli.mjs');
    expect(codexToml).toContain('mcp-proxy');

    const opencodeJson = JSON.parse(
      readFileSync(join(homeDir, '.config', 'opencode', 'opencode.json'), 'utf8'),
    ) as { mcp: { servers?: Record<string, unknown> } };
    expect(opencodeJson.mcp.servers?.['linear-oauth']).toEqual({
      type: 'local',
      command: [process.execPath, '/opt/cairn/dist/cli.mjs', 'mcp-proxy', 'linear-oauth'],
    });
    expect(opencodeJson.mcp.servers?.['plain-http']).toEqual({
      type: 'remote',
      url: 'https://plain.example.com/mcp',
      headers: { 'X-Api-Key': 'key-1' },
    });
  });

  it('converges static HTTP MCP with custom headers across Claude, Codex, OpenCode, and Pi', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-syncv2-http-headers-'));
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    mkdirSync(join(homeDir, '.config', 'opencode'), { recursive: true });
    mkdirSync(join(homeDir, '.pi', 'agent'), { recursive: true });

    await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'machine-1',
      harnesses: ['claude', 'codex', 'opencode', 'pi'],
      skills: [],
      mcpServers: [
        {
          id: 'mcp-ctx7',
          slug: 'custom-ctx7',
          label: 'Custom Context7',
          transport: 'http',
          url: 'https://mcp.context7.com/mcp',
          headers: { 'X-Probe-Key': 'ok' },
          scope: 'global',
          enabled: true,
        },
      ],
    });

    const claudeJson = JSON.parse(readFileSync(join(homeDir, '.claude.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(claudeJson.mcpServers['custom-ctx7']).toEqual({
      type: 'http',
      url: 'https://mcp.context7.com/mcp',
      headers: { 'X-Probe-Key': 'ok' },
    });

    const piJson = JSON.parse(readFileSync(join(homeDir, '.pi', 'agent', 'mcp.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(piJson.mcpServers['custom-ctx7']).toEqual({
      url: 'https://mcp.context7.com/mcp',
      headers: { 'X-Probe-Key': 'ok' },
    });

    const codexToml = readFileSync(join(homeDir, '.codex', 'config.toml'), 'utf8');
    expect(codexToml).toContain('[mcp_servers.custom-ctx7.http_headers]');
    expect(codexToml).toContain('X-Probe-Key = "ok"');

    const opencodeJson = JSON.parse(
      readFileSync(join(homeDir, '.config', 'opencode', 'opencode.json'), 'utf8'),
    ) as { mcp: { servers?: Record<string, unknown> } };
    expect(opencodeJson.mcp.servers?.['custom-ctx7']).toEqual({
      type: 'remote',
      url: 'https://mcp.context7.com/mcp',
      headers: { 'X-Probe-Key': 'ok' },
    });
  });

  it('falls back to copying full skill directory on symlink EPERM and updates computeLocalSkillsMcpFingerprint on disk edits', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-syncv2-eperm-'));
    mkdirSync(join(homeDir, '.claude'), { recursive: true });

    await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'machine-1',
      harnesses: ['claude'],
      symlinkSync: () => {
        const err = new Error('operation not permitted') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      },
      skills: [
        {
          id: 'sk-eperm',
          slug: 'win-skill',
          name: 'Win Skill',
          content: '# Win\n',
          files: [
            { path: 'SKILL.md', content: '# Win\n' },
            { path: 'scripts/run.ps1', content: 'Write-Output "ok"\n' },
          ],
          enabled: true,
        } as never,
      ],
      mcpServers: [],
    });

    const projected = join(homeDir, '.claude', 'skills', 'win-skill');
    expect(lstatSync(projected).isSymbolicLink()).toBe(false);
    expect(lstatSync(projected).isDirectory()).toBe(true);
    expect(readFileSync(join(projected, 'scripts', 'run.ps1'), 'utf8')).toBe('Write-Output "ok"\n');

    const fp1 = mod.computeLocalSkillsMcpFingerprint({ homeDir, harnesses: ['claude'] });
    const fp2 = mod.computeLocalSkillsMcpFingerprint({ homeDir, harnesses: ['claude'] });
    expect(fp1).toBe(fp2);

    writeFileSync(
      join(homeDir, '.claude.json'),
      JSON.stringify({ mcpServers: { a: { command: 'node' } } }),
    );
    const fp3 = mod.computeLocalSkillsMcpFingerprint({ homeDir, harnesses: ['claude'] });
    expect(fp3).not.toBe(fp1);

    writeFileSync(
      join(homeDir, '.agents', 'skills', 'win-skill', 'SKILL.md'),
      '---\nname: Win Skill Edited\n---\n# Updated locally\n',
      'utf8',
    );
    const fp4 = mod.computeLocalSkillsMcpFingerprint({ homeDir, harnesses: ['claude'] });
    expect(fp4).not.toBe(fp3);

    const rediscovered = await mod.discoverLocalSkillsAndMcp({ homeDir, harnesses: ['claude'] });
    const edited = rediscovered.skills.find((s) => s.slug === 'win-skill');
    expect(edited?.name).toBe('Win Skill Edited');
    expect(edited?.files?.length).toBe(2);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves POSIX executable bit on discovery/materialization and updates fingerprint on chmod',
    async () => {
      const mod = await import('../src/skills-mcp-sync.js');
      const homeDir = mkdtempSync(join(tmpdir(), 'cairn-sync-exec-'));
      const skillDir = join(homeDir, '.claude', 'skills', 'exec-skill');
      mkdirSync(join(skillDir, 'scripts'), { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: exec-skill\n---\n# Exec\n', 'utf8');
      const scriptPath = join(skillDir, 'scripts', 'run.sh');
      writeFileSync(scriptPath, '#!/bin/sh\necho ok\n', 'utf8');
      chmodSync(scriptPath, 0o755);

      const discovered = await mod.discoverLocalSkillsAndMcp({ homeDir, harnesses: ['claude'] });
      const sk = discovered.skills.find((s) => s.slug === 'exec-skill');
      expect(sk?.files?.find((f) => f.path === 'scripts/run.sh')?.executable).toBe(true);
      expect(sk?.files?.find((f) => f.path === 'SKILL.md')?.executable).toBeUndefined();

      const fpBefore = mod.computeLocalSkillsMcpFingerprint({ homeDir, harnesses: ['claude'] });
      chmodSync(scriptPath, 0o644);
      const fpAfter = mod.computeLocalSkillsMcpFingerprint({ homeDir, harnesses: ['claude'] });
      expect(fpAfter).not.toBe(fpBefore);

      const targetHome = mkdtempSync(join(tmpdir(), 'cairn-sync-exec-dst-'));
      mkdirSync(join(targetHome, '.claude'), { recursive: true });
      await mod.convergeSkillsAndMcp({
        homeDir: targetHome,
        machineId: 'm-dst',
        harnesses: ['claude'],
        skills: [
          {
            id: 'exec-skill',
            slug: 'exec-skill',
            name: 'exec-skill',
            content: '# Exec\n',
            files: [
              { path: 'SKILL.md', content: '# Exec\n' },
              { path: 'scripts/run.sh', content: '#!/bin/sh\necho ok\n', executable: true },
            ],
            enabled: true,
          },
        ],
        mcpServers: [],
      });

      const materializedScript = join(
        targetHome,
        '.agents',
        'skills',
        'exec-skill',
        'scripts',
        'run.sh',
      );
      const materializedMd = join(targetHome, '.agents', 'skills', 'exec-skill', 'SKILL.md');
      expect((statSync(materializedScript).mode & 0o111) !== 0).toBe(true);
      expect((statSync(materializedMd).mode & 0o111) !== 0).toBe(false);
    },
  );

  it('discovers symlinked global instructions, refuses conflicting overwrite, backs up before forceApply, projects across installed harnesses without phantom dirs, and scans broken symlinks', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-gi-home-'));
    mkdirSync(join(homeDir, '.agents', 'claude'), { recursive: true });
    const legacyTarget = join(homeDir, '.agents', 'claude', 'CLAUDE.md');
    writeFileSync(legacyTarget, '# Legacy Local Rules\nKeep me safe!\n', 'utf8');
    symlinkSync('.agents/claude/CLAUDE.md', join(homeDir, 'AGENTS.md'));

    mkdirSync(join(homeDir, '.claude', 'skills'), { recursive: true });
    mkdirSync(join(homeDir, '.codex'), { recursive: true });
    mkdirSync(join(homeDir, '.gemini'), { recursive: true });
    mkdirSync(join(homeDir, '.config', 'opencode'), { recursive: true });
    mkdirSync(join(homeDir, '.pi', 'agent'), { recursive: true });
    symlinkSync(
      '/nonexistent/missing-skill-target',
      join(homeDir, '.claude', 'skills', 'broken-skill'),
    );

    const allHarnesses = Object.keys(OAR_HARNESS_CATALOG) as Array<
      keyof typeof OAR_HARNESS_CATALOG
    >;
    const discovered = await mod.discoverLocalSkillsAndMcp({ homeDir, harnesses: allHarnesses });
    expect(discovered.globalInstructions?.content).toBe('# Legacy Local Rules\nKeep me safe!\n');
    expect(discovered.globalInstructions?.baseHash).toBeNull();

    const conflictRes = await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'm-1',
      harnesses: allHarnesses,
      skills: [],
      mcpServers: [],
      globalInstructions: {
        content: '# Team Canonical Rules\n',
        contentHash: 'hash-canonical-1',
        updatedAt: Date.now(),
      },
    });
    expect(conflictRes.globalInstructionsStatus).toBe('conflict');
    expect(conflictRes.brokenSymlinks).toContain('~/.claude/skills/broken-skill');
    expect(readFileSync(join(homeDir, 'AGENTS.md'), 'utf8')).toBe(
      '# Legacy Local Rules\nKeep me safe!\n',
    );

    const canonicalContentV1 = '# Team Canonical Rules\n';
    const canonicalHashV1 = createHash('sha256').update(canonicalContentV1, 'utf8').digest('hex');
    const resolvedRes = await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'm-1',
      harnesses: allHarnesses,
      skills: [],
      mcpServers: [],
      globalInstructions: {
        content: canonicalContentV1,
        contentHash: canonicalHashV1,
        updatedAt: Date.now(),
        forceApply: true,
      },
    });
    expect(resolvedRes.globalInstructionsStatus).toBe('synced');
    const canonicalPath = join(homeDir, '.agents', 'AGENTS.md');
    expect(readFileSync(canonicalPath, 'utf8')).toBe('# Team Canonical Rules\n');

    const backupDir = join(homeDir, '.cairn', 'backups', 'instructions');
    const backups = readdirSync(backupDir);
    expect(backups.length).toBeGreaterThanOrEqual(1);
    const backedUpContents = backups.map((f) => readFileSync(join(backupDir, f), 'utf8'));
    expect(backedUpContents).toContain('# Legacy Local Rules\nKeep me safe!\n');

    const canonicalReal = realpathSync(canonicalPath);
    for (const relLink of [
      'AGENTS.md',
      '.claude/CLAUDE.md',
      '.codex/AGENTS.md',
      '.gemini/GEMINI.md',
      '.gemini/AGENTS.md',
      '.config/opencode/AGENTS.md',
      '.pi/agent/AGENTS.md',
    ]) {
      const linkPath = join(homeDir, relLink);
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(realpathSync(linkPath)).toBe(canonicalReal);
    }

    expect(existsSync(join(homeDir, '.cursor'))).toBe(false);
    expect(existsSync(join(homeDir, '.kimi'))).toBe(false);
    expect(existsSync(join(homeDir, '.vibe'))).toBe(false);

    const ffRes = await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'm-1',
      harnesses: allHarnesses,
      skills: [],
      mcpServers: [],
      globalInstructions: {
        content: '# Team Canonical Rules v2\n',
        contentHash: 'hash-canonical-2',
        updatedAt: Date.now() + 1000,
      },
    });
    expect(ffRes.globalInstructionsStatus).toBe('synced');
    expect(readFileSync(canonicalPath, 'utf8')).toBe('# Team Canonical Rules v2\n');
  });

  it('cleanBrokenSymlinks removes only dangling links inside harness roots while keeping valid links and regular files', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-clean-broken-'));
    mkdirSync(join(homeDir, '.agents', 'skills', 'real-skill'), { recursive: true });
    writeFileSync(join(homeDir, '.agents', 'skills', 'real-skill', 'SKILL.md'), '# Real\n', 'utf8');
    mkdirSync(join(homeDir, '.claude', 'skills'), { recursive: true });
    symlinkSync(
      join(homeDir, '.agents', 'skills', 'real-skill'),
      join(homeDir, '.claude', 'skills', 'real-skill'),
    );
    symlinkSync('/nonexistent/missing-a', join(homeDir, '.claude', 'skills', 'broken-a'));
    symlinkSync('/nonexistent/missing-b', join(homeDir, '.agents', 'skills', 'broken-b'));
    symlinkSync('/nonexistent/missing-c', join(homeDir, '.claude', 'CLAUDE.md'));
    symlinkSync('/nonexistent/external-untouched', join(homeDir, 'outside-dangling'));

    const res = mod.cleanBrokenSymlinks({ homeDir, harnesses: ['claude'] });
    expect(res.removed).toEqual([
      '~/.agents/skills/broken-b',
      '~/.claude/CLAUDE.md',
      '~/.claude/skills/broken-a',
    ]);
    expect(res.remaining).toEqual([]);
    expect(existsSync(join(homeDir, '.claude', 'skills', 'real-skill', 'SKILL.md'))).toBe(true);
    let brokenRemoved = false;
    try {
      lstatSync(join(homeDir, '.claude', 'skills', 'broken-a'));
    } catch {
      brokenRemoved = true;
    }
    expect(brokenRemoved).toBe(true);
    expect(lstatSync(join(homeDir, 'outside-dangling')).isSymbolicLink()).toBe(true);
  });

  it('resolves Windows PATHEXT commands and avoids rewriting unchanged EPERM fallback files on repeated converge', async () => {
    const mod = await import('../src/skills-mcp-sync.js');
    const winBin = mkdtempSync(join(tmpdir(), 'cairn-win-bin-'));
    writeFileSync(join(winBin, 'npx.cmd'), '@echo off\r\n', 'utf8');
    writeFileSync(join(winBin, 'tool.exe'), 'mz', 'utf8');

    expect(
      mod.checkStdioCommandAvailable('npx', {
        platform: 'win32',
        env: { PATH: winBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      }),
    ).toEqual({ available: true, reason: null });
    expect(
      mod.checkStdioCommandAvailable('tool', {
        platform: 'win32',
        env: { PATH: winBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      }),
    ).toEqual({ available: true, reason: null });
    expect(
      mod.checkStdioCommandAvailable('missingcmd', {
        platform: 'win32',
        env: { PATH: winBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      }),
    ).toEqual({ available: false, reason: 'command_not_found' });

    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-win-eperm-gi-'));
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    const content = '# Windows Rules\n';
    const contentHash = createHash('sha256').update(content, 'utf8').digest('hex');
    const throwEperm = () => {
      const err = new Error('operation not permitted') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    };

    await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'm-win',
      harnesses: ['claude'],
      symlinkSync: throwEperm,
      skills: [
        {
          id: 'sk-w',
          slug: 'win-copy-skill',
          name: 'Win Copy',
          content: '# Win Copy\n',
          files: [{ path: 'SKILL.md', content: '# Win Copy\n' }],
          enabled: true,
        },
      ],
      mcpServers: [],
      globalInstructions: { content, contentHash, updatedAt: Date.now() },
    });

    const claudeGi = join(homeDir, '.claude', 'CLAUDE.md');
    const claudeSkMd = join(homeDir, '.claude', 'skills', 'win-copy-skill', 'SKILL.md');
    const sentinelTime = new Date(1_700_000_000_000);
    utimesSync(claudeGi, sentinelTime, sentinelTime);
    utimesSync(claudeSkMd, sentinelTime, sentinelTime);
    const fp1 = mod.computeLocalSkillsMcpFingerprint({ homeDir, harnesses: ['claude'] });

    await mod.convergeSkillsAndMcp({
      homeDir,
      machineId: 'm-win',
      harnesses: ['claude'],
      symlinkSync: throwEperm,
      skills: [
        {
          id: 'sk-w',
          slug: 'win-copy-skill',
          name: 'Win Copy',
          content: '# Win Copy\n',
          files: [{ path: 'SKILL.md', content: '# Win Copy\n' }],
          enabled: true,
        },
      ],
      mcpServers: [],
      globalInstructions: { content, contentHash, updatedAt: Date.now() },
    });

    expect(Math.floor(statSync(claudeGi).mtimeMs)).toBe(1_700_000_000_000);
    expect(Math.floor(statSync(claudeSkMd).mtimeMs)).toBe(1_700_000_000_000);
    const fp2 = mod.computeLocalSkillsMcpFingerprint({ homeDir, harnesses: ['claude'] });
    expect(fp2).toBe(fp1);
  });
});
