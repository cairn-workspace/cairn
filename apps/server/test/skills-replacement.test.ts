import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { writeSkillSource } from '../src/services/integrations/skill-source-store.js';
import {
  createLocalSkill,
  hashSkillDir,
  updateLocalSkill,
  verifySkillIntegrity,
} from '../src/services/integrations/skills.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer;
afterEach(() => {
  s?.dispose();
});

function skillMd(name: string, body = '1. Step one.\n'): string {
  return `---\nname: ${name}\ndescription: ${name} description\n---\n\n${body}`;
}

describe('W2-C skills discovery, SHA-256 guard, shallow git import & skill-creator', () => {
  test('SHA-256 tamper protection leaves user-edited skills Left alone', async () => {
    s = bootServer();
    createLocalSkill(
      {
        db: s.db,
        skillsDir: s.skillsDir,
        teamId: s.team.id,
        actor: { type: 'member', id: s.user.id },
      },
      {
        name: 'deploy-check',
        description: 'deploy-check description',
        files: [{ path: 'SKILL.md', content: skillMd('deploy-check', 'original body') }],
      },
    );
    const skillDir = join(s.skillsDir, 'deploy-check');
    const initialSha = hashSkillDir(skillDir);
    await writeSkillSource(s.skillSourcesPath, {
      skillId: 'deploy-check',
      kind: 'localPath',
      ref: '/tmp/origin',
      importedAt: Date.now(),
      refreshedAt: null,
      teamId: s.team.id,
      sourceHash: initialSha,
      installedHash: initialSha,
    });

    expect(verifySkillIntegrity(skillDir, initialSha).status).toBe('intact');

    // User edits SKILL.md on disk
    writeFileSync(join(skillDir, 'SKILL.md'), skillMd('deploy-check', 'user customized body'));
    const check = verifySkillIntegrity(skillDir, initialSha);
    expect(check.intact).toBe(false);
    expect(check.status).toBe('Left alone');

    // Agent cannot overwrite a user-edited skill
    expect(() =>
      updateLocalSkill(
        {
          db: s.db,
          skillsDir: s.skillsDir,
          teamId: s.team.id,
          actor: { type: 'agent', id: 'chief' },
          skillSourcesPath: s.skillSourcesPath,
        },
        'deploy-check',
        {
          name: 'deploy-check',
          description: 'deploy-check description',
          files: [{ path: 'SKILL.md', content: skillMd('deploy-check', 'agent overwrite') }],
        },
      ),
    ).toThrow(/Left alone/);
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf8')).toContain('user customized body');
  });

  test('foreground user-invoked skill-creator is recognized and writable by member', () => {
    s = bootServer();
    const created = createLocalSkill(
      {
        db: s.db,
        skillsDir: s.skillsDir,
        teamId: s.team.id,
        actor: { type: 'member', id: s.user.id },
      },
      {
        name: 'skill-creator',
        description: 'skill-creator description',
        files: [{ path: 'SKILL.md', content: skillMd('skill-creator', 'interactive guide') }],
      },
    );
    expect(created.id).toBe('skill-creator');
  });
});
