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
import { checkStdioCommandAvailable } from '@cairn/oar-runtime/stdio-mcp-proxy';
import { OAR_HARNESS_CATALOG } from '@cairn/shared';
import { describe, expect, it } from 'vitest';

describe('s290 daemon 24-harness discovery, convergence & preflight', () => {
  it('discovers local skills and MCP configs across all 24 harnesses and converges skills without writing MCP into host configs', async () => {
    const mod = await import('../src/sync/index.js');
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
    });

    expect(result.syncedSkillsCount).toBe(1);
    const claudeJson = JSON.parse(readFileSync(join(homeDir, '.claude.json'), 'utf8'));
    expect(Object.keys(claudeJson.mcpServers)).toEqual(['user-local-mcp']);
    expect(existsSync(join(homeDir, '.claude', 'skills', 'cairn-global-skill', 'SKILL.md'))).toBe(
      true,
    );
  });

  it('parses skill frontmatter, Codex TOML MCP configs, and stdio command availability edge cases', async () => {
    const mod = await import('../src/sync/index.js');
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

    expect(checkStdioCommandAvailable('').available).toBe(false);
    expect(checkStdioCommandAvailable('   ').available).toBe(false);
    expect(checkStdioCommandAvailable(homeDir).available).toBe(false);
    expect(checkStdioCommandAvailable(join(homeDir, 'nonexistent-binary'))).toEqual({
      available: false,
      reason: 'command_not_found',
    });
    expect(checkStdioCommandAvailable(process.execPath).available).toBe(true);
    expect(checkStdioCommandAvailable('node')).toEqual({
      available: true,
      reason: null,
    });
  });

  it('leaves host MCP config files untouched, skips phantom directories for uninstalled harnesses, and discovers env/headers', async () => {
    const mod = await import('../src/sync/index.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-s290-safe-'));
    const projectDir = mkdtempSync(join(tmpdir(), 'cairn-s290-safe-proj-'));

    const opencodeDir = join(homeDir, '.config', 'opencode');
    mkdirSync(opencodeDir, { recursive: true });
    const jsoncOriginal =
      '{\n  // user comment\n  "mcp": { "keep": { "type": "remote", "url": "https://keep.example" } },\n}\n';
    writeFileSync(join(opencodeDir, 'opencode.json'), jsoncOriginal, 'utf8');

    const claudeOriginal = JSON.stringify({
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
    });
    writeFileSync(join(homeDir, '.claude.json'), claudeOriginal, 'utf8');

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
    });

    expect(readFileSync(join(opencodeDir, 'opencode.json'), 'utf8')).toBe(jsoncOriginal);
    expect(existsSync(join(homeDir, '.bottega'))).toBe(false);
    expect(existsSync(join(homeDir, '.factory'))).toBe(false);
    expect(existsSync(join(homeDir, '.qoder'))).toBe(false);
    expect(readFileSync(join(homeDir, '.claude.json'), 'utf8')).toBe(claudeOriginal);
  });

  it('ignores malformed/non-string TOML inline tables, detects dotdir-only harnesses without phantom home files, and recursively removes stale skills', async () => {
    const mod = await import('../src/sync/index.js');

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
    });
    const syncedSkillDir = join(claudeParentHome, '.claude', 'skills', 'stale-demo');
    expect(existsSync(join(syncedSkillDir, 'SKILL.md'))).toBe(true);

    await mod.convergeSkillsAndMcp({
      homeDir: claudeParentHome,
      machineId: 'machine-1',
      harnesses: ['claude'],
      skills: [],
    });
    expect(existsSync(syncedSkillDir)).toBe(false);
  });

  it('discovers without projectDir, deduplicates skills/MCP across harnesses and manifest, and parses TOML/opencode HTTP entries', async () => {
    const mod = await import('../src/sync/index.js');
    const homeDir = mkdtempSync(join(tmpdir(), 'cairn-s175-disc-'));
    mkdirSync(join(homeDir, '.claude', 'skills', 'dup-sk'), { recursive: true });
    mkdirSync(join(homeDir, '.codex', 'skills', 'dup-sk'), { recursive: true });
    mkdirSync(join(homeDir, '.config', 'opencode'), { recursive: true });
    mkdirSync(join(homeDir, '.cairn'), { recursive: true });
    writeFileSync(
      join(homeDir, '.cairn', 'cairn-sync-manifest.json'),
      JSON.stringify({ skillSlugs: [], mcpNames: ['managed-mcp'] }),
      'utf8',
    );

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

    writeFileSync(
      join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'managed-mcp': { url: 'https://managed.example.com' },
          'dup-mcp': { url: 'https://dup.example.com' },
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(homeDir, '.codex', 'config.toml'),
      '[mcp_servers."managed-mcp"]\nurl = "https://managed.example.com"\n\n[mcp_servers."dup-mcp"]\nurl = "https://dup-codex.example.com"\n\n[mcp_servers."toml-http"]\nurl = "https://toml.example.com/mcp"\n',
      'utf8',
    );
    writeFileSync(
      join(homeDir, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({
        mcp: {
          'dup-mcp': { url: 'https://dup-oc.example.com' },
          'oc-stdio': { command: ['node', '-v'] },
          'oc-http': { url: 'https://oc.example.com/mcp' },
          'oc-empty': {},
        },
      }),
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

  it('filters skills by enabled and machineIds (including empty array) during convergence', async () => {
    const mod = await import('../src/sync/index.js');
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
    });

    expect(result.syncedSkillsCount).toBe(1);
    expect(existsSync(join(homeDir, '.claude', 'skills', 'sk-empty-machines', 'SKILL.md'))).toBe(
      true,
    );
    expect(existsSync(join(homeDir, '.claude', 'skills', 'sk-disabled'))).toBe(false);
    expect(existsSync(join(homeDir, '.claude', 'skills', 'sk-other-machine'))).toBe(false);
  });

  it('heals dangling skill symlinks, isolates path conflicts, removes stale symlinks, skips unchanged writes, and tolerates unreadable local discovery', async () => {
    const mod = await import('../src/sync/index.js');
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
    });

    expect(lstatSync(danglingActive).isSymbolicLink()).toBe(true);
    expect(statSync(danglingActive).isDirectory()).toBe(true);
    expect(readFileSync(join(danglingActive, 'SKILL.md'), 'utf8')).toBe('# Recovered Skill\n');

    expect(() => lstatSync(staleBroken)).toThrow();

    expect(readFileSync(fileConflict, 'utf8')).toBe('user regular file');
    expect(existsSync(join(codexSkillsRoot, 'file-conflict', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(homeDir, '.claude.json'))).toBe(false);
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
});

describe('sync-v2 daemon engine: stdlib parsers, canonical symlinks, harness MCP discovery', () => {
  it('discovers opencode.jsonc and legacy opencode.json MCP entries, skipping disabled and Cairn-written ones', async () => {
    const mod = await import('../src/sync/index.js');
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
  });

  it('discovers Codex TOML MCP entries with smol-toml, skipping disabled and Cairn-written ones and reading env subtables', async () => {
    const mod = await import('../src/sync/index.js');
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
        'command = "node"',
        'args = ["iphone-mcp.js"]',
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
  });

  it('converges multi-file skills to canonical ~/.agents/skills, projects symlinks to harnesses + ~/.gemini/skills, handles EPERM fallback & safe stale cleanup', async () => {
    const mod = await import('../src/sync/index.js');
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

  it('falls back to copying full skill directory on symlink EPERM and updates computeLocalSkillsMcpFingerprint on disk edits', async () => {
    const mod = await import('../src/sync/index.js');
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
      const mod = await import('../src/sync/index.js');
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
    const mod = await import('../src/sync/index.js');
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
    expect(readdirSync(homeDir)).not.toContain('AGENTS.md');
    for (const relLink of [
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
      globalInstructions: {
        content: '# Team Canonical Rules v2\n',
        contentHash: 'hash-canonical-2',
        updatedAt: Date.now() + 1000,
      },
    });
    expect(ffRes.globalInstructionsStatus).toBe('synced');
    expect(readFileSync(canonicalPath, 'utf8')).toBe('# Team Canonical Rules v2\n');
  });

  it('keeps one copy of the global instructions above a working folder, and a file the owner wrote there', async () => {
    const mod = await import('../src/sync/index.js');
    const content = '# Team rules\n';
    const sync = async (homeDir: string, canSymlink = true) => {
      const res = await mod.convergeSkillsAndMcp({
        homeDir,
        machineId: 'm-1',
        harnesses: ['claude'],
        skills: [],
        ...(canSymlink
          ? {}
          : {
              symlinkSync: () => {
                throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
              },
            }),
        globalInstructions: {
          content,
          contentHash: createHash('sha256').update(content, 'utf8').digest('hex'),
          updatedAt: Date.now(),
          forceApply: true,
        },
      });
      expect(res.globalInstructionsStatus).toBe('synced');
      expect(readFileSync(join(homeDir, '.claude', 'CLAUDE.md'), 'utf8')).toBe(content);
    };
    const home = (prepare: (dir: string) => void) => {
      const dir = mkdtempSync(join(tmpdir(), 'cairn-gi-once-'));
      mkdirSync(join(dir, '.claude'));
      mkdirSync(join(dir, '.agents'));
      writeFileSync(join(dir, '.agents', 'AGENTS.md'), content);
      prepare(dir);
      return dir;
    };

    const linked = home((dir) => symlinkSync('.agents/AGENTS.md', join(dir, 'AGENTS.md')));
    await sync(linked);
    expect(readdirSync(linked)).not.toContain('AGENTS.md');

    const copied = home((dir) => writeFileSync(join(dir, 'AGENTS.md'), content));
    await sync(copied, false);
    expect(readdirSync(copied)).not.toContain('AGENTS.md');

    const own = home((dir) => writeFileSync(join(dir, 'AGENTS.md'), '# My own notes\n'));
    await sync(own);
    expect(readFileSync(join(own, 'AGENTS.md'), 'utf8')).toBe('# My own notes\n');
  });

  it('resolves Windows PATHEXT commands and avoids rewriting unchanged EPERM fallback files on repeated converge', async () => {
    const mod = await import('../src/sync/index.js');
    const winBin = mkdtempSync(join(tmpdir(), 'cairn-win-bin-'));
    writeFileSync(join(winBin, 'npx.cmd'), '@echo off\r\n', 'utf8');
    writeFileSync(join(winBin, 'tool.exe'), 'mz', 'utf8');

    expect(
      checkStdioCommandAvailable('npx', {
        platform: 'win32',
        env: { PATH: winBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      }),
    ).toEqual({ available: true, reason: null });
    expect(
      checkStdioCommandAvailable('tool', {
        platform: 'win32',
        env: { PATH: winBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      }),
    ).toEqual({ available: true, reason: null });
    expect(
      checkStdioCommandAvailable('missingcmd', {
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
      globalInstructions: { content, contentHash, updatedAt: Date.now() },
    });

    expect(Math.floor(statSync(claudeGi).mtimeMs)).toBe(1_700_000_000_000);
    expect(Math.floor(statSync(claudeSkMd).mtimeMs)).toBe(1_700_000_000_000);
    const fp2 = mod.computeLocalSkillsMcpFingerprint({ homeDir, harnesses: ['claude'] });
    expect(fp2).toBe(fp1);
  });

  it('discovers and fingerprints project .agents/skills once even when .claude/skills symlinks to it', async () => {
    const mod = await import('../src/sync/index.js');
    const root = mkdtempSync(join(tmpdir(), 'cairn-project-agents-skills-'));
    const homeDir = join(root, 'home');
    const projectDir = join(root, 'repo');
    const skillDir = join(projectDir, '.agents', 'skills', 'deslopify');
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(join(projectDir, '.claude'), { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: deslopify\ndescription: Simplify codebase\n---\n# Deslopify\n',
    );
    symlinkSync('../.agents/skills', join(projectDir, '.claude', 'skills'));

    const discovered = await mod.discoverLocalSkillsAndMcp({
      homeDir,
      projectDir,
      harnesses: ['claude', 'antigravity'],
    });
    const matches = discovered.skills.filter((s) => s.slug === 'deslopify');
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      slug: 'deslopify',
      name: 'deslopify',
      harness: 'shared',
      scope: 'project',
    });

    const fpBefore = mod.computeLocalSkillsMcpFingerprint({
      homeDir,
      projectDir,
      harnesses: ['claude', 'antigravity'],
    });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: deslopify\ndescription: Simplify codebase v2\n---\n# Deslopify v2\n',
    );
    const fpAfter = mod.computeLocalSkillsMcpFingerprint({
      homeDir,
      projectDir,
      harnesses: ['claude', 'antigravity'],
    });
    expect(fpAfter).not.toBe(fpBefore);
  });
});
