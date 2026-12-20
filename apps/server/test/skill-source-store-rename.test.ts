import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  moveSkillSourceSync,
  readSkillSource,
  writeSkillSource,
} from '../src/services/integrations/skill-source-store.js';
import { bootServer, req, type TestServer } from './helpers.js';

let s: TestServer;

afterEach(() => s?.dispose());

function skillMd(id: string, body: string): string {
  return `---\nname: ${id}\ndescription: ${id} procedure\n---\n\n${body}\n`;
}

describe('skill rename migrates skill-sources.json (#5670)', () => {
  test('moveSkillSourceSync handles same-id, missing-id, and valid move with cache invalidation', async () => {
    s = bootServer();
    await writeSkillSource(s.skillSourcesPath, {
      skillId: 'alpha',
      teamId: s.team.id,
      kind: 'github',
      ref: 'owner/repo/skills/alpha',
      importedAt: 1_700_000_000_000,
      refreshedAt: 1_700_000_000_000,
      installedHash: 'abc123',
    });

    expect(readSkillSource(s.skillSourcesPath, 'alpha')?.skillId).toBe('alpha');
    expect(moveSkillSourceSync(s.skillSourcesPath, 'alpha', 'alpha')).toBe(false);
    expect(readSkillSource(s.skillSourcesPath, 'alpha')?.skillId).toBe('alpha');

    expect(moveSkillSourceSync(s.skillSourcesPath, 'missing-skill', 'beta')).toBe(false);
    expect(readSkillSource(s.skillSourcesPath, 'beta')).toBeNull();

    expect(moveSkillSourceSync(s.skillSourcesPath, 'alpha', 'beta')).toBe(true);
    expect(readSkillSource(s.skillSourcesPath, 'alpha')).toBeNull();
    expect(readSkillSource(s.skillSourcesPath, 'beta')).toMatchObject({
      skillId: 'beta',
      teamId: s.team.id,
      kind: 'github',
      ref: 'owner/repo/skills/alpha',
      installedHash: 'abc123',
    });
  });

  test('PUT /api/teams/:id/skills/:sid migrates source record to new id and DELETE leaves no orphan', async () => {
    s = bootServer();
    mkdirSync(join(s.skillsDir, 'imported-old'), { recursive: true });
    writeFileSync(join(s.skillsDir, 'imported-old', 'SKILL.md'), skillMd('imported-old', 'v1'));

    await writeSkillSource(s.skillSourcesPath, {
      skillId: 'imported-old',
      teamId: s.team.id,
      kind: 'github',
      ref: 'owner/repo/skills/imported-old',
      importedAt: 1_700_000_000_000,
      refreshedAt: 1_700_000_000_000,
      installedHash: 'deadbeef',
    });

    const renameRes = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/imported-old`, {
      name: 'imported-new',
      description: 'imported-new procedure',
      files: [{ path: 'SKILL.md', content: skillMd('imported-new', 'v2') }],
    });
    expect(renameRes.status).toBe(200);

    expect(readSkillSource(s.skillSourcesPath, 'imported-old')).toBeNull();
    expect(readSkillSource(s.skillSourcesPath, 'imported-new')).toMatchObject({
      skillId: 'imported-new',
      kind: 'github',
      ref: 'owner/repo/skills/imported-old',
      installedHash: 'deadbeef',
    });

    const deleteRes = await req(s.app, 'DELETE', `/api/teams/${s.team.id}/skills/imported-new`);
    expect(deleteRes.status).toBe(200);

    expect(readSkillSource(s.skillSourcesPath, 'imported-new')).toBeNull();
    expect(readSkillSource(s.skillSourcesPath, 'imported-old')).toBeNull();
  });

  test('renaming a local skill without a source entry leaves skill-sources.json clean', async () => {
    s = bootServer();
    mkdirSync(join(s.skillsDir, 'local-old'), { recursive: true });
    writeFileSync(join(s.skillsDir, 'local-old', 'SKILL.md'), skillMd('local-old', 'v1'));

    const renameRes = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/local-old`, {
      name: 'local-new',
      description: 'local-new procedure',
      files: [{ path: 'SKILL.md', content: skillMd('local-new', 'v2') }],
    });
    expect(renameRes.status).toBe(200);
    expect(readSkillSource(s.skillSourcesPath, 'local-old')).toBeNull();
    expect(readSkillSource(s.skillSourcesPath, 'local-new')).toBeNull();
  });
});
