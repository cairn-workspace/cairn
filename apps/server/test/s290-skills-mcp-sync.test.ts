import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { mcpConnector, team } from '../src/db/schema.js';
import { buildLazySkillsIndexBlock } from '../src/services/oar-worker-dispatch.js';
import {
  buildMachineSyncBundle,
  ingestMachineSyncReport,
  type SecretBox,
} from '../src/services/skills-sync.js';

const testBox: SecretBox = {
  seal: (plaintext) => `sealed:${Buffer.from(plaintext, 'utf8').toString('base64')}`,
  open: (ciphertext) => Buffer.from(ciphertext.replace(/^sealed:/, ''), 'base64').toString('utf8'),
};

describe('s290 server bidirectional skills/mcp sync, secrets, and lazy skill:// dispatch', () => {
  it('ingests local skill + stdio MCP from machine A, encrypts secrets, tracks availability, and syncs to machine B', () => {
    const db = openMemoryDb();
    const now = Date.now();
    db.insert(team).values({ id: 'team-s290', name: 'S290 Team', createdAt: now }).run();
    const skillsDir = mkdtempSync(join(tmpdir(), 'cairn-s290-skills-'));
    const deps = { db, box: testBox, skillsDir };

    const bundleA = ingestMachineSyncReport(
      deps,
      { id: 'm-a', teamId: 'team-s290' },
      {
        discoveredSkills: [
          {
            slug: 'local-deploy',
            name: 'Local Deploy',
            description: 'Local deploy checklist',
            content:
              '---\nname: Local Deploy\ndescription: Local deploy checklist\n---\nRun checks.\n',
            harness: 'claude',
            path: '/home/user/.claude/skills/local-deploy/SKILL.md',
          },
        ],
        discoveredMcpServers: [
          {
            name: 'local-github',
            transport: 'stdio',
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: { GITHUB_TOKEN: 'ghp_secret_value_290' },
            scope: 'global',
            harness: 'claude',
            configPath: '/home/user/.claude.json',
          },
        ],
      },
    );

    expect(bundleA.skills.some((s) => s.slug === 'local-deploy')).toBe(true);
    const mcpA = bundleA.mcpServers.find((m) => m.slug === 'local-github');
    expect(mcpA).toBeDefined();
    expect(mcpA?.env).toEqual({ GITHUB_TOKEN: 'ghp_secret_value_290' });

    const storedRow = db.select().from(mcpConnector).where(eq(mcpConnector.id, mcpA!.id)).get();
    expect(storedRow?.valuesCipher).toMatch(/^sealed:/);
    expect(storedRow?.valuesCipher).not.toContain('ghp_secret_value_290');
    expect(storedRow?.origin).toBe('local');
    expect(storedRow?.sourceHarness).toBe('claude');

    const bundleB = ingestMachineSyncReport(
      deps,
      { id: 'm-b', teamId: 'team-s290' },
      {
        availability: [{ connectorId: mcpA!.id, available: false, reason: 'command_not_found' }],
      },
    );
    expect(bundleB.skills.some((s) => s.slug === 'local-deploy')).toBe(true);
    expect(bundleB.mcpServers.some((m) => m.slug === 'local-github')).toBe(true);

    const updatedRow = db.select().from(mcpConnector).where(eq(mcpConnector.id, mcpA!.id)).get();
    expect(updatedRow?.machineAvailability?.['m-b']?.available).toBe(false);
    expect(updatedRow?.machineAvailability?.['m-b']?.reason).toBe('command_not_found');

    const freshBundle = buildMachineSyncBundle(deps, { id: 'm-b', teamId: 'team-s290' });
    expect(freshBundle.syncRevision).toBeTruthy();
  });

  it('injects Amp-style lazy skill:// index into OAR worker dispatch prompt', () => {
    const block = buildLazySkillsIndexBlock([
      {
        id: 'sk-123',
        name: 'deploy-check',
        description: 'Verify deployment health',
      },
    ]);
    expect(block).toContain('skill://sk-123/SKILL.md');
    expect(block).toContain('deploy-check');
  });
});
