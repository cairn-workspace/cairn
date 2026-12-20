import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { openMemoryDb } from '../src/db/client.js';
import { machine, mcpConnector, skillState, team } from '../src/db/schema.js';
import { importLocalMcp, localMcpEntries } from '../src/services/integrations/mcp-local.js';
import {
  buildMachineSyncBundle,
  computeSyncRevision,
  ingestMachineSyncReport,
  type SecretBox,
  type SkillsSyncDeps,
} from '../src/services/integrations/skills-sync.js';

const testBox: SecretBox = {
  seal: (plaintext) => `sealed:${Buffer.from(plaintext, 'utf8').toString('base64')}`,
  open: (ciphertext) => Buffer.from(ciphertext.replace(/^sealed:/, ''), 'base64').toString('utf8'),
};

const tempDirs: string[] = [];

function addRunner(deps: SkillsSyncDeps, teamId: string, id: string): void {
  deps.db
    .insert(machine)
    .values(readyMachine({ id, teamId, name: id, online: true }))
    .run();
}

function importFoundAndBundle(deps: SkillsSyncDeps, teamId: string, machineId: string) {
  for (const entry of localMcpEntries(deps, teamId)) {
    if (entry.importable) importLocalMcp(deps, teamId, entry.key);
  }
  return buildMachineSyncBundle(deps, { id: machineId, teamId });
}

function makeFixture(): { deps: SkillsSyncDeps; teamId: string } {
  const db = openMemoryDb();
  const teamId = 'team-skills-sync';
  db.insert(team).values({ id: teamId, name: 'Skills Sync Team', createdAt: Date.now() }).run();
  const skillsDir = mkdtempSync(join(tmpdir(), 'cairn-skills-sync-'));
  tempDirs.push(skillsDir);
  return { deps: { db, box: testBox, skillsDir }, teamId };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('skills-sync', () => {
  it('defaults untracked local skills to enabled=true in both computeSyncRevision and buildMachineSyncBundle', () => {
    const { deps, teamId } = makeFixture();
    const skillDir = join(deps.skillsDir, 'release-check');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: release-check\ndescription: Release checklist\n---\nVerify builds.\n',
      'utf8',
    );

    const revUntracked = computeSyncRevision(deps, teamId);
    const bundleUntracked = buildMachineSyncBundle(deps, { id: 'm-1', teamId });
    expect(bundleUntracked.skills).toHaveLength(1);
    expect(bundleUntracked.skills[0]).toMatchObject({
      slug: 'release-check',
      enabled: true,
      machineIds: null,
    });

    const now = Date.now();
    deps.db
      .insert(skillState)
      .values({
        skillId: 'release-check',
        useCount: 0,
        lastUsedAt: null,
        locked: false,
        trackedSince: now,
        archivedAt: null,
        archivedDir: null,
        enabled: true,
        origin: 'local',
        sourceHarness: 'claude',
        sourceMachineId: 'm-1',
        machineIds: null,
      })
      .run();

    expect(computeSyncRevision(deps, teamId)).toBe(revUntracked);

    deps.db
      .update(skillState)
      .set({ enabled: false })
      .where(eq(skillState.skillId, 'release-check'))
      .run();

    expect(computeSyncRevision(deps, teamId)).not.toBe(revUntracked);
    const bundleDisabled = buildMachineSyncBundle(deps, { id: 'm-1', teamId });
    expect(bundleDisabled.skills[0]?.enabled).toBe(false);
  });

  it('enforces skill machineIds allowlists and sends every MCP server to every runner', () => {
    const { deps, teamId } = makeFixture();
    const now = Date.now();

    for (const slug of ['skill-all-empty', 'skill-only-a']) {
      const dir = join(deps.skillsDir, slug);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${slug}\n---\nBody\n`, 'utf8');
    }

    deps.db
      .insert(skillState)
      .values([
        {
          skillId: 'skill-all-empty',
          useCount: 0,
          lastUsedAt: null,
          locked: false,
          trackedSince: now,
          archivedAt: null,
          archivedDir: null,
          enabled: true,
          origin: 'local',
          sourceHarness: null,
          sourceMachineId: null,
          machineIds: [],
        },
        {
          skillId: 'skill-only-a',
          useCount: 0,
          lastUsedAt: null,
          locked: false,
          trackedSince: now,
          archivedAt: null,
          archivedDir: null,
          enabled: true,
          origin: 'local',
          sourceHarness: null,
          sourceMachineId: null,
          machineIds: ['m-a'],
        },
      ])
      .run();

    deps.db
      .insert(mcpConnector)
      .values({
        id: 'mcp-everywhere',
        teamId,
        slug: 'mcp-everywhere',
        label: 'Everywhere MCP',
        catalogId: null,
        transport: 'stdio',
        url: null,
        command: 'npx',
        args: [],
        origin: 'cairn',
        sourceHarness: null,
        sourceMachineId: null,
        machineAvailability: null,
        headerNames: [],
        valuesCipher: null,
        authKind: 'none',
        status: 'unchecked',
        statusReason: null,
        toolCount: null,
        checkedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const bundleA = buildMachineSyncBundle(deps, { id: 'm-a', teamId });
    expect(bundleA.skills.map((s) => s.slug).sort()).toEqual(['skill-all-empty', 'skill-only-a']);
    expect(bundleA.mcpServers.map((m) => m.slug)).toEqual(['mcp-everywhere']);

    const bundleB = buildMachineSyncBundle(deps, { id: 'm-b', teamId });
    expect(bundleB.skills.map((s) => s.slug)).toEqual(['skill-all-empty']);
    expect(bundleB.mcpServers.map((m) => m.slug)).toEqual(['mcp-everywhere']);
  });

  it('ingests discovered skills into pre-existing empty directories with enabled=true and locked=false', () => {
    const { deps, teamId } = makeFixture();
    mkdirSync(join(deps.skillsDir, 'preexisting-dir'), { recursive: true });

    const bundle = ingestMachineSyncReport(
      deps,
      { id: 'm-a', teamId },
      {
        discoveredSkills: [
          {
            slug: 'preexisting-dir',
            name: 'Preexisting Dir',
            description: 'Recovered skill',
            content: '---\nname: preexisting-dir\ndescription: Recovered skill\n---\nSteps.\n',
            harness: 'codex',
            path: '/tmp/preexisting-dir/SKILL.md',
          },
        ],
      },
    );

    const syncedSkill = bundle.skills.find((s) => s.slug === 'preexisting-dir');
    expect(syncedSkill).toMatchObject({
      slug: 'preexisting-dir',
      enabled: true,
    });

    const row = deps.db
      .select()
      .from(skillState)
      .where(eq(skillState.skillId, 'preexisting-dir'))
      .get();
    expect(row).toMatchObject({
      skillId: 'preexisting-dir',
      enabled: true,
      locked: false,
      origin: 'local',
      sourceHarness: 'codex',
      sourceMachineId: 'm-a',
    });
  });

  it('imports HTTP and stdio MCP entries found on a runner with exact transport fields, authKind, secrets, and validation', () => {
    const { deps, teamId } = makeFixture();

    addRunner(deps, teamId, 'm-a');
    ingestMachineSyncReport(
      deps,
      { id: 'm-a', teamId },
      {
        discoveredMcpServers: [
          {
            name: 'remote-linear',
            transport: 'http',
            url: 'https://mcp.linear.example/sse',
            headers: { Authorization: 'Bearer lin_secret_123' },
            scope: 'global',
            harness: 'cursor',
            configPath: '/home/user/.cursor/mcp.json',
          },
          {
            name: 'remote-public',
            transport: 'http',
            url: 'https://mcp.public.example/sse',
            scope: 'global',
            harness: 'cursor',
            configPath: '/home/user/.cursor/mcp.json',
          },
          {
            name: 'local-sqlite',
            transport: 'stdio',
            command: 'uvx',
            args: ['mcp-server-sqlite', '--db', '/tmp/test.db'],
            env: { SQLITE_KEY: 'key_456' },
            scope: 'global',
            harness: 'claude',
            configPath: '/home/user/.claude.json',
          },
          {
            name: 'local-no-env',
            transport: 'stdio',
            command: 'node',
            scope: 'global',
            harness: 'claude',
            configPath: '/home/user/.claude.json',
          },
          {
            name: 'broken-stdio-no-command',
            transport: 'stdio',
            scope: 'global',
            harness: 'claude',
            configPath: '/home/user/.claude.json',
          },
          {
            name: 'broken-http-no-url',
            transport: 'http',
            scope: 'global',
            harness: 'cursor',
            configPath: '/home/user/.cursor/mcp.json',
          },
        ],
      },
    );
    const bundle = importFoundAndBundle(deps, teamId, 'm-a');

    const imported = deps.db
      .select({ slug: mcpConnector.slug })
      .from(mcpConnector)
      .all()
      .map((row) => row.slug)
      .sort();
    expect(imported).toEqual(['local-no-env', 'local-sqlite', 'remote-linear', 'remote-public']);
    expect(bundle.mcpServers.map((m) => m.slug).sort()).toEqual(['local-no-env', 'local-sqlite']);

    const linearRow = deps.db
      .select()
      .from(mcpConnector)
      .where(eq(mcpConnector.slug, 'remote-linear'))
      .get();
    expect(linearRow).toMatchObject({
      transport: 'http',
      url: 'https://mcp.linear.example/sse',
      command: null,
      args: null,
      authKind: 'static',
      headerNames: ['Authorization'],
    });
    expect(linearRow?.valuesCipher).toMatch(/^sealed:/);

    const publicRow = deps.db
      .select()
      .from(mcpConnector)
      .where(eq(mcpConnector.slug, 'remote-public'))
      .get();
    expect(publicRow).toMatchObject({
      transport: 'http',
      url: 'https://mcp.public.example/sse',
      authKind: 'none',
      headerNames: [],
      valuesCipher: null,
    });

    const sqliteBundle = bundle.mcpServers.find((m) => m.slug === 'local-sqlite');
    expect(sqliteBundle).toEqual({
      id: expect.any(String),
      slug: 'local-sqlite',
      command: 'uvx',
      args: ['mcp-server-sqlite', '--db', '/tmp/test.db'],
      env: { SQLITE_KEY: 'key_456' },
    });

    const sqliteRow = deps.db
      .select()
      .from(mcpConnector)
      .where(eq(mcpConnector.slug, 'local-sqlite'))
      .get();
    expect(sqliteRow).toMatchObject({
      transport: 'stdio',
      url: null,
      command: 'uvx',
      args: ['mcp-server-sqlite', '--db', '/tmp/test.db'],
      authKind: 'none',
      headerNames: ['SQLITE_KEY'],
    });

    expect(bundle.mcpServers.find((m) => m.slug === 'local-no-env')).toEqual({
      id: expect.any(String),
      slug: 'local-no-env',
      command: 'node',
      args: [],
      env: {},
    });
  });

  it('imports only entries another runner can start from the same text: no ssh hops, app-private binaries or duplicates', () => {
    const { deps, teamId } = makeFixture();

    addRunner(deps, teamId, 'm-a');
    ingestMachineSyncReport(
      deps,
      { id: 'm-a', teamId },
      {
        discoveredMcpServers: [
          {
            name: 'browsermcp-mac',
            transport: 'stdio',
            command: 'ssh',
            args: ['-T', 'macbook', 'npx @browsermcp/mcp'],
            scope: 'global',
            harness: 'claude',
            configPath: '/home/user/.claude.json',
          },
          {
            name: 'computer-use',
            transport: 'stdio',
            command: './Codex Computer Use.app/Contents/MacOS/SkyComputerUseClient',
            args: ['mcp'],
            scope: 'global',
            harness: 'codex',
            configPath: '/home/user/.codex/config.toml',
          },
          {
            name: 'node_repl',
            transport: 'stdio',
            command: '/usr/lib/chatgpt/resources/cua_node/bin/node_repl',
            args: [],
            scope: 'global',
            harness: 'codex',
            configPath: '/home/user/.codex/config.toml',
          },
          {
            name: 'cua-driver',
            transport: 'stdio',
            command: '/Users/user/.local/bin/cua-driver',
            args: ['mcp'],
            scope: 'global',
            harness: 'claude',
            configPath: '/home/user/.claude.json',
          },
          {
            name: 'valid-playwright',
            transport: 'stdio',
            command: 'npx',
            args: ['@playwright/mcp@latest'],
            scope: 'global',
            harness: 'pi',
            configPath: '/home/user/.pi/mcp.json',
          },
          {
            name: 'playwright-again',
            transport: 'stdio',
            command: 'npx',
            args: ['@playwright/mcp@latest'],
            scope: 'global',
            harness: 'codex',
            configPath: '/home/user/.codex/config.toml',
          },
        ],
      },
    );
    const bundle = importFoundAndBundle(deps, teamId, 'm-a');

    expect(bundle.mcpServers.map((m) => [m.slug, m.command])).toEqual([
      ['cua-driver', 'cua-driver'],
      ['valid-playwright', 'npx'],
    ]);
    expect(
      deps.db
        .select({ slug: mcpConnector.slug })
        .from(mcpConnector)
        .all()
        .map((row) => row.slug)
        .sort(),
    ).toEqual(['cua-driver', 'valid-playwright']);
    expect(
      deps.db.select().from(mcpConnector).where(eq(mcpConnector.slug, 'valid-playwright')).get(),
    ).toMatchObject({ status: 'unchecked', origin: 'local' });
  });
});
